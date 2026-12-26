import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { createHash } from 'node:crypto';
import type { CanonicalSession, DesktopAgent } from '../shared/ir';
import type { HistoryPanelData, PanelMessage } from '../shared/types';
import { redact } from './message-text';
import type { SessionHubRegistry } from './registry';
import type { Link } from './native-hook';
import { walkFiles } from './paths';

const host = '127.0.0.1';
const invalid = /^(?:【Session Hub · 来自 |::browser-complete\{|<send_user_message_question_reply>|<turn_aborted>|<hook_context>|<environment_context>)/;

export function panelMessages(s: CanonicalSession, agent: DesktopAgent): PanelMessage[] {
  const rows: PanelMessage[] = [];
  for (const [i, m] of s.messages.entries()) {
    if (m.role !== 'user' && m.role !== 'assistant') continue;
    if (m.mirrored || invalid.test(m.text.trimStart()) || m.text.startsWith('[Session Hub / app history]')) continue;
    let text = m.text.trim();
    if (m.role === 'user' && text.startsWith('# Files mentioned by the user:') && text.includes('## My request:')) {
      text = text.slice(text.indexOf('## My request:') + '## My request:'.length)
        .replace(/<image name=[^>]+>/g, '').trim();
    }
    const images = (m.images ?? []).filter(x => /^data:image\/(png|jpeg|jpg|webp|gif);base64,/i.test(x));
    if (!text && !images.length) continue;
    rows.push({ id: agent + '-' + i, role: m.role, agent, text: redact(text),
      timestamp: m.timestamp, progress: m.phase === 'commentary', images: images.length ? images : undefined });
  }
  return rows;
}

// Preserve the original order within each transcript, including restored turns
// without timestamps. Only compare times between the heads of the two streams.
export function mergePanel(a: PanelMessage[], b: PanelMessage[]) {
  const when = (m: PanelMessage) => Date.parse(m.timestamp ?? '') || 0;
  let i = 0, j = 0;
  const rows: PanelMessage[] = [];
  while (i < a.length || j < b.length) {
    rows.push(j === b.length || i < a.length && when(a[i]) <= when(b[j]) ? a[i++] : b[j++]);
  }
  return rows;
}

function stamp(file: string) {
  const stat = fs.statSync(file);
  return file + ':' + stat.ino + ':' + stat.size + ':' + stat.mtimeMs;
}

interface Snapshot { stamp: string; version: string; data: HistoryPanelData }

// A loopback, read-only surface for the two Apps' built-in browsers. No
// user-supplied filenames, executable actions, proxy routes or model access.
export class HistoryPanel {
  private server?: http.Server;
  private origin = '';
  private cache = new Map<string, Snapshot>();

  constructor(private registry: SessionHubRegistry, private dist: string) {}

  async start(port = 47361) {
    if (this.origin) return;
    const server = http.createServer((req, res) => this.handle(req, res));
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => resolve());
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw Error('无法启动本机历史面板');
    this.origin = 'http://' + host + ':' + address.port;
    this.server = server;
  }

  close() {
    this.server?.close();
    this.server?.closeAllConnections();
    this.cache.clear();
    this.origin = '';
  }

  revoke(id: string) { this.cache.delete(id); }

  url(id: string) {
    if (!this.origin) throw Error('本机历史面板未启动，请检查是否重复打开了 Hub。');
    if (!this.registry.bridge.linkForPanel(id)) throw Error('配对已断开');
    // The random pairing UUID stays in the URL fragment, outside HTTP logs.
    return this.origin + '/#' + id;
  }

  private snapshot(link: Link) {
    const paths = this.registry.paths;
    const agFile = path.join(paths.antigravityBrainDir, link.antigravity.id, '.system_generated/logs/transcript.jsonl');
    const full = path.join(path.dirname(agFile), 'transcript_full.jsonl');
    const cxFiles = walkFiles(paths.codexSessionsDir,
      f => f.includes(link.codex.id) && /\.jsonl(\.zst)?$/.test(f), 5);
    if (!cxFiles.length) cxFiles.push(link.codex.file);
    const logs = [agFile, ...(fs.existsSync(full) ? [full] : []), ...cxFiles, ...(link.workbuddy && fs.existsSync(link.workbuddy.file) ? [link.workbuddy.file] : [])];
    const key = logs.map(stamp).join('|');
    const cached = this.cache.get(link.id);
    if (cached?.stamp === key) return cached;
    const cx = this.registry.getSession('codex:' + link.codex.id);
    const adapter = this.registry.getAdapter('antigravity');
    const ag = adapter?.readSession(paths, link.antigravity.id, agFile);
    if (!cx || !ag || [cx, ag].some(s => !s.workspacePath || fs.realpathSync(s.workspacePath) !== link.workspace)) {
      throw Error('会话不可用或目录已变化');
    }
    const extra = fs.existsSync(full) && fs.realpathSync(full) === full
      ? adapter?.readSession(paths, link.antigravity.id, full) : null;
    // Supplement only matching step IDs. The full log can lag the active one.
    if (extra) {
      const map = new Map(extra.messages.map(m => [m.id, m]));
      for (const m of ag.messages) {
        const other = map.get(m.id);
        if (other?.role === m.role && other.timestamp === m.timestamp && other.text.length > m.text.length) m.text = other.text;
      }
    }
    let rows = mergePanel(panelMessages(cx, 'codex'), panelMessages(ag, 'antigravity'));
    if (link.workbuddy && fs.existsSync(link.workbuddy.file)) {
      const wb = this.registry.getSession('workbuddy:' + link.workbuddy.id);
      if (wb && wb.workspacePath && fs.realpathSync(wb.workspacePath) === link.workspace) {
        rows = mergePanel(rows, panelMessages(wb, 'workbuddy'));
      }
    }
    const data = { project: path.basename(link.workspace), rows };
    const snapshot = { stamp: key, version: createHash('sha256').update(JSON.stringify(data)).digest('hex'), data };
    this.cache.set(link.id, snapshot);
    if (this.cache.size > 4) this.cache.delete(this.cache.keys().next().value!);
    return snapshot;
  }

  private handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const fail = (status: number) => { res.statusCode = status; res.end(); };
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
    if (req.method !== 'GET' || 'http://' + req.headers.host !== this.origin ||
        (req.headers.origin && req.headers.origin !== this.origin)) return fail(403);
    const url = req.url ?? '';
    try {
      if (url === '/history') {
        const id = req.headers['x-session-link'];
        if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id)) return fail(403);
        const link = this.registry.bridge.linkForPanel(id);
        if (!link) { this.revoke(id); return fail(410); }
        const snapshot = this.snapshot(link);
        const tag = '"' + snapshot.version + '"';
        res.setHeader('ETag', tag);
        if (req.headers['if-none-match'] === tag) return fail(304);
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.end(JSON.stringify(snapshot.data));
        return;
      }
      const file = url === '/' ? 'mirror.html' : /^\/assets\/[a-zA-Z0-9_-]+\.(js|css)$/.test(url) ? url.slice(1) : '';
      if (!file) return fail(404);
      res.setHeader('Content-Type', file.endsWith('.html') ? 'text/html; charset=utf-8' :
        file.endsWith('.css') ? 'text/css' : 'text/javascript');
      res.end(fs.readFileSync(path.join(this.dist, file)));
    } catch { fail(503); }
  }
}
