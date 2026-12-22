import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { CanonicalSession } from '../shared/ir';
import type { NativeCopyPreview, NativeCopyRequest } from '../shared/types';
import type { SessionHubRegistry } from './registry';
import { nativeHistory } from './native-history';
import { codexHistory, codexId } from './native-codex';
import { antigravityHistory, ensureOffline, readCatalog } from './native-antigravity';

const digest = (data: unknown) => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/;
const mkdir = (dir: string) => fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

function stage(file: string, bytes: Buffer) {
  const temp = path.join(path.dirname(file), '.hub-' + randomUUID() + '.tmp');
  const fd = fs.openSync(temp, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, bytes);
    fs.fsyncSync(fd);
  } catch (error) {
    fs.unlinkSync(temp);
    throw error;
  } finally { fs.closeSync(fd); }
  return temp;
}

// Hard-linking a complete staged file fails atomically if the destination exists.
function publish(file: string, bytes: Buffer) {
  const temp = stage(file, bytes);
  try { fs.linkSync(temp, file); } finally { fs.unlinkSync(temp); }
}

function resolveSources(registry: SessionHubRegistry, uids: string[]) {
  if (!Array.isArray(uids) || !uids.length || uids.length > 2 || new Set(uids).size !== uids.length) throw Error('请选择一至两条不同的会话。');
  const indexed = registry.searchSessions('');
  const sources = [...uids].sort().map(uid => {
    const summary = indexed.find(item => item.uid === uid);
    if (!summary?.workspacePath) throw Error('会话不在项目列表中，请刷新。');
    if (summary.shared) {
      const state = registry.chats.sync(uid, 0);
      if (state.running || state.desktop || state.shared.warning) throw Error(state.shared.warning || '请等当前任务完成后再导入。');
    }
    const session = registry.getSession(uid);
    if (!session?.workspacePath || session.uid !== uid ||
      fs.realpathSync(session.workspacePath) !== fs.realpathSync(summary.workspacePath)) throw Error('会话或目录已变更，请刷新。');
    if (!session.shared && session.agent === 'antigravity') {
      const full = path.join(path.dirname(session.sourceFilePath), 'transcript_full.jsonl');
      if (fs.existsSync(full) && fs.realpathSync(full) === full) {
        const extra = registry.getAdapter('antigravity')?.readSession(registry.paths, session.nativeId, full);
        const messages = new Map(extra?.messages.map(m => [m.id, m]));
        for (const m of session.messages) {
          const match = messages.get(m.id);
          if (match?.role === m.role && match.timestamp === m.timestamp && match.text.length > m.text.length) m.text = match.text;
        }
      }
    }
    return session;
  });
  if (sources.length > 1 && sources.some(s => s.shared)) throw Error('统一会话请单独导入。');
  return sources;
}

function plan(sources: CanonicalSession[]) {
  const workspace = fs.realpathSync(sources[0].workspacePath!);
  if (!fs.statSync(workspace).isDirectory() || sources.some(s => fs.realpathSync(s.workspacePath!) !== workspace)) {
    throw Error('只能合并同一项目目录下的会话。');
  }
  const { turns, omitted, images, overlap } = nativeHistory(sources);
  if (!turns.length) throw Error('没有可导入的完整文字问答。');
  const lines = turns.flat();
  const size = lines.reduce((n, line) => n + Buffer.byteLength(line.text), 0);
  if (size > 12 * 1024 * 1024) throw Error('可见文字超过 12 MiB，请选择较短的会话。');
  return { turns, workspace, omitted, images, overlap, count: lines.length, chars: lines.reduce((n,l) => n + l.text.length, 0) };
}

function rolloutName(id: string) {
  const date = new Date(parseInt(id.replaceAll('-', '').slice(0, 12), 16));
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 19);
  return path.join(...local.slice(0, 10).split('-'), 'rollout-' + local.replaceAll(':', '-') + '-' + id + '.jsonl');
}

interface Receipt { id: string; hashes: string[] }

export class NativeCopies {
  constructor(private readonly registry: SessionHubRegistry) {}

  private prepare(request: NativeCopyRequest) {
    const { uids, target } = request;
    if (target !== 'codex' && target !== 'antigravity') throw Error('未知目标 App。');
    const paths = this.registry.paths;
    const sources = resolveSources(this.registry, uids);
    const { turns, workspace, omitted, images, overlap, count, chars } = plan(sources);
    const root = path.join(paths.hubDataDir, 'native-copies');
    const key = digest([workspace, [...uids].sort(), target]);
    const hashes = turns.map(t => digest(t));
    const version = digest([key, hashes]);
    const receipt = path.join(root, version + '.json');
    const latest = path.join(root, key + '.latest');
    const ag = path.dirname(paths.antigravityBrainDir);
    const preferred = sources.find(s => !s.shared && s.agent === 'antigravity')?.nativeId;
    const catalog = target === 'antigravity' ? readCatalog(ag, workspace, preferred) : undefined;
    const destination = (id: string) => target === 'codex'
      ? path.join(paths.codexSessionsDir, rolloutName(id)) : path.join(ag, 'conversations', id + '.db');
    let existing: string | undefined;
    if (fs.existsSync(receipt)) {
      const r: Receipt = JSON.parse(fs.readFileSync(receipt, 'utf8'));
      if (!uuid.test(r.id)) throw Error('导入记录损坏。');
      if (fs.existsSync(destination(r.id)) && (!catalog || catalog.entries.has(r.id))) existing = r.id;
    }
    let added: number | undefined;
    if (fs.existsSync(latest)) {
      const old: Receipt = JSON.parse(fs.readFileSync(latest, 'utf8'));
      if (old.hashes.every((hash, i) => hashes[i] === hash)) added = hashes.length - old.hashes.length;
    }
    let blocked: string | undefined;
    if (!existing && catalog) {
      try { ensureOffline(ag); } catch (e) { blocked = (e as Error).message; }
    }
    const preview: NativeCopyPreview = {
      version, count, chars, omitted, images, overlap, added, existing, blocked, turns: turns.length,
      sample: turns.slice(-2).flat().map(m => ({ role: m.role, text: m.text.slice(0, 160) })),
    };
    return { preview, hashes, receipt, latest, destination, catalog, ag, workspace, turns };
  }

  preview(request: NativeCopyRequest) { return this.prepare(request).preview; }

  async create(request: NativeCopyRequest, version: string) {
    const root = path.join(this.registry.paths.hubDataDir, 'native-copies');
    mkdir(root);
    const lock = path.join(root, 'publishing');
    try { fs.mkdirSync(lock, { mode: 0o700 }); }
    catch { throw Error('另一次导入还未结束，请稍后重试。'); }
    try {
      const p = this.prepare(request);
      if (version !== p.preview.version) throw Error('消息已变化，请刷新预览后再导入。');
      if (p.preview.existing) return p.preview.existing;
      if (p.preview.blocked) throw Error(p.preview.blocked);
      const now = Date.now();
      const id = p.catalog ? randomUUID() : codexId(now);
      const file = p.destination(id);
      if (p.catalog) {
        const { bytes, after } = await antigravityHistory(id, p.catalog, p.turns, now);
        const backup = path.join(root, id + '.before.pb');
        publish(backup, p.catalog.before);
        const temp = stage(p.catalog.file, after);
        try {
          const check = () => {
            ensureOffline(p.ag);
            if (!fs.readFileSync(p.catalog!.file).equals(p.catalog!.before)) throw Error('索引已变化，请刷新预览。');
          };
          check();
          publish(file, bytes);
          try {
            check();
            fs.renameSync(temp, p.catalog.file);
          } catch (e) {
            // Only our new, still unregistered file is eligible for rollback.
            if (fs.readFileSync(file).equals(bytes) && !fs.readFileSync(p.catalog.file).includes(id)) fs.unlinkSync(file);
            throw e;
          }
        } finally { if (fs.existsSync(temp)) fs.unlinkSync(temp); }
      } else {
        mkdir(path.dirname(file));
        publish(file, codexHistory(id, p.workspace, p.turns, now));
      }
      const record = Buffer.from(JSON.stringify({ id, hashes: p.hashes }));
      fs.renameSync(stage(p.receipt, record), p.receipt);
      fs.renameSync(stage(p.latest, record), p.latest);
      return id;
    } finally { fs.rmdirSync(lock); }
  }
}
