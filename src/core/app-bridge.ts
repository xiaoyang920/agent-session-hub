import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { CanonicalSession, ChatAgent } from '../shared/ir';
import type { AppLinkStatus } from '../shared/types';
import { findExecutable, type PlatformPaths } from './paths';
import { shellQuotePosix, shellQuoteWinCmd } from './launcher';
import { hookTurns, initialCursor, selectTurns, writePrivate, type Cursor, type Link } from './native-hook';
import { validId } from './app-sidecar';
import { NativeSync } from './native-sync';
import type { SharedChats } from './shared-chats';

const key = 'agent-session-hub';
const pretty = (value: unknown) => JSON.stringify(value, null, 2) + '\n';

function readOptional(file: string) {
  try { return fs.readFileSync(file, 'utf8'); }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
}

function settings(file: string) {
  const original = readOptional(file);
  const data = JSON.parse(original ?? '{}');
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error('无效的钩子配置 ' + file);
  return { file, original, data };
}

// Check for the exact batch independently of the sender's cursor. A process
// writing stdout alone cannot establish that an App consumed the result.
function receipt(agent: ChatAgent, file: string, batch?: string) {
  if (!batch || !/^[0-9A-F]{8}$/.test(batch) || file.endsWith('.zst')) return {};
  let recorded = false, replied = false;
  try {
    const fd = fs.openSync(file, 'r');
    let tail: Buffer;
    try {
      const size = fs.fstatSync(fd).size;
      const buf = Buffer.alloc(Math.min(size, 512 * 1024));
      tail = buf.subarray(0, fs.readSync(fd, buf, 0, buf.length, size - buf.length));
    } finally { fs.closeSync(fd); }
    for (const line of tail.toString('utf8').split('\n')) {
      if (!line.includes(batch)) continue;
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      const p = row?.payload;
      const ag = agent === 'antigravity';
      if (!ag && (row?.type !== 'response_item' || p?.type !== 'message')) continue;
      const text = ag ? row?.content : p.content?.map?.((part: { text?: string }) => part?.text).join(' ');
      if (typeof text !== 'string') continue;
      if ((ag ? row.source === 'SYSTEM_SDK' : p.role === 'developer') &&
          text.includes('同步批次 ' + batch)) recorded = true;
      if ((ag ? row.type === 'PLANNER_RESPONSE' : p.role === 'assistant' && p.phase !== 'commentary') &&
          text.includes(batch)) replied = true;
    }
  } catch { /* An unavailable or rotated transcript is not proof of delivery. */ }
  return { recorded, replied };
}

export class AppBridge {
  private native: NativeSync;
  private root: string;
  private index: string;
  constructor(private paths: PlatformPaths, private chats: SharedChats) {
    this.native = new NativeSync(paths);
    this.root = path.join(paths.hubDataDir, 'bridge');
    this.index = path.join(this.root, 'links.json');
  }

  private links(): Link[] {
    return JSON.parse(readOptional(this.index) ?? '[]');
  }

  directLink(thread: string, id: string, agent: ChatAgent) {
    if (agent !== 'codex' && agent !== 'antigravity') throw Error('无效的目标 App。');
    const link = this.links().find(l => l.thread === thread && l.id === id);
    if (!link || !validId.test(id) || !validId.test(link[agent].id)) throw Error('配对已变化，请重新选择原生会话。');
    return link;
  }

  linkForPanel(id: string) {
    return this.links().find(link => link.id === id);
  }

  // Only cache counts, never copies of message text.
  private previews = new Map<string, { key: string; count: number }>();

  private pending(link: Link, agent: ChatAgent, cursor: Cursor) {
    const source = agent === 'codex' ? 'antigravity' : 'codex';
    const peer: Cursor = JSON.parse(fs.readFileSync(path.join(this.root, link.id, source + '.json'), 'utf8'));
    if (cursor.moved || peer.moved) return;
    const file = peer.ownLog ?? link[source].file;
    const stat = fs.statSync(file);
    const key = JSON.stringify([file, stat.size, stat.ctimeMs, cursor.file, cursor.offset, cursor.anchor, cursor.seed?.length]);
    const id = link.id + agent;
    const last = this.previews.get(id);
    if (last?.key === key) return last.count;
    const count = hookTurns(source, file, { ...cursor }).length;
    this.previews.set(id, { key, count });
    return count;
  }

  list(): AppLinkStatus[] {
    return this.links().map(link => {
      const { id, workspace, thread, codex, antigravity } = link;
      const native = this.native.snapshot(link);
      const status = (agent: ChatAgent) => {
        try {
          const cursor: Cursor = JSON.parse(fs.readFileSync(path.join(this.root, id, agent + '.json'), 'utf8'));
          const { seen, injected, error, batch, count, ownLog } = cursor;
          const source = agent === 'codex' ? 'antigravity' : 'codex';
          let pending: number | undefined;
          try {
            pending = native ? hookTurns(source, link[source].file, cursor, native.context[agent] ?? []).length
              : this.pending(link, agent, cursor);
          } catch { /* A moving log is not proof of an empty queue. */ }
          const log = agent === 'codex' ? ownLog ?? codex.file : antigravity.file;
          return { seen, injected, error, batch, count, pending, ...receipt(agent, log, batch) };
        } catch { return { error: '本地同步状态不可读，请重新配对' }; }
      };
      return { id, workspace, thread, nativeSync: native?.status, codex: { id: codex.id, title: codex.title },
        antigravity: { id: antigravity.id, title: antigravity.title },
        status: { codex: status('codex'), antigravity: status('antigravity') } };
    });
  }

  // Existing pairings keep the same command, permissions, cursors and queue.
  upgradeHooks() {
    if (this.links().length && readOptional(path.join(this.root, 'command.txt'))) this.installScripts();
  }

  private installScripts() {
    for (const name of ['message-text.js', 'native-hook.js']) {
      const code = fs.readFileSync(path.join(__dirname, name), 'utf8');
      const dest = path.join(this.root, name);
      if (readOptional(dest) !== code) writePrivate(dest, code);
    }
  }

  private stillPaired = (link: Link) => JSON.stringify(this.linkForPanel(link.id)) === JSON.stringify(link);

  async setNativeSync(id: string, enabled: boolean) {
    const link = this.linkForPanel(id);
    if (!link || typeof enabled !== 'boolean' || process.platform !== 'darwin') throw Error('请选择 Mac 上已配对的会话。');
    if (enabled) {
      this.installScripts();
      await this.native.enable(link, () => this.stillPaired(link));
    } else this.native.disable(link);
    return this.list();
  }

  pollNativeSync() {
    return this.native.tick(this.links(), this.stillPaired);
  }

  // Merge only our exact handlers. Preserve unrelated hooks and restore the
  // previous files if either write (or the pairing transaction) fails.
  private configure(enable: boolean, commit: () => void) {
    const cx = settings(path.join(this.paths.home, '.codex', 'hooks.json'));
    const ag = settings(path.join(this.paths.home, '.gemini/config/hooks.json'));
    const quote = process.platform === 'win32' ? shellQuoteWinCmd : shellQuotePosix;
    const node = findExecutable(['node']);
    const script = path.join(this.root, 'native-hook.js');
    const commandFile = path.join(this.root, 'command.txt');
    const previous = readOptional(commandFile);
    if (enable && !node) throw Error('运行本地钩子需要 Node.js，请安装 Node.js 后重新配对。');
    const command = quote(node ?? '') + ' ' + quote(script);
    const ours = (cmd: unknown) => typeof cmd === 'string' && (cmd === previous || cmd === command);
    const groups = cx.data.hooks?.UserPromptSubmit ?? [];
    if (!Array.isArray(groups) || (cx.data.hooks !== undefined &&
        (!cx.data.hooks || typeof cx.data.hooks !== 'object' || Array.isArray(cx.data.hooks)))) {
      throw Error('请检查 Codex hooks.json 格式。');
    }
    const rest = groups.filter(g => !(g?.hooks?.length === 1 && ours(g.hooks[0]?.command)));
    const old = ag.data[key];
    if (old !== undefined && !(old?.PreInvocation?.length === 1 && ours(old.PreInvocation[0]?.command))) {
      throw Error('Antigravity 中已存在同名钩子，请检查 hooks.json。');
    }
    if (enable) {
      this.installScripts();
      const handler = { type: 'command', command, timeout: 5 };
      rest.push({ hooks: [{ ...handler, additionalContextLimit: 10000 }] });
      cx.data.hooks ??= {};
      ag.data[key] = { ...old, PreInvocation: [handler] };
    } else if (old) {
      delete old.PreInvocation;
      if (!Object.keys(old).some(k => k !== 'enabled')) delete ag.data[key];
    }
    if (rest.length) cx.data.hooks.UserPromptSubmit = rest;
    else if (groups.length) delete cx.data.hooks.UserPromptSubmit;
    const undo: Array<() => void> = [];
    try {
      for (const { file, original, data } of [cx, ag]) {
        if (JSON.stringify(JSON.parse(original ?? '{}')) === JSON.stringify(data)) continue;
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        if (original !== readOptional(file) || (original !== undefined && fs.lstatSync(file).isSymbolicLink())) {
          throw Error('钩子配置已变动或使用了符号链接，请检查 ' + file);
        }
        if (original !== undefined && !fs.existsSync(file + '.before-session-hub')) {
          writePrivate(file + '.before-session-hub', original);
        }
        writePrivate(file, pretty(data));
        undo.push(() => original === undefined ? fs.unlinkSync(file) : writePrivate(file, original));
      }
      if (enable) writePrivate(commandFile, command);
      commit();
    } catch (error) {
      for (const restore of undo.reverse()) restore();
      throw error;
    }
  }

  connect(cx: CanonicalSession, ag: CanonicalSession, thread?: string) {
    if (!cx.workspacePath || !ag.workspacePath || cx.agent !== 'codex' || ag.agent !== 'antigravity' ||
        cx.shared || ag.shared || !cx.userMessageCount || !ag.userMessageCount ||
        ![cx, ag].every(s => /^[\w-]+$/.test(s.nativeId))) throw Error('请选择两条有项目目录的原生主会话。');
    const workspace = fs.realpathSync(cx.workspacePath);
    if (fs.realpathSync(ag.workspacePath) !== workspace) throw Error('仅允许同一项目目录的会话配对。');
    if (fs.realpathSync(ag.sourceFilePath) !== path.join(fs.realpathSync(this.paths.antigravityBrainDir),
        ag.nativeId, '.system_generated/logs/transcript.jsonl') ||
        !fs.realpathSync(cx.sourceFilePath).startsWith(fs.realpathSync(this.paths.codexSessionsDir) + path.sep)) {
      throw Error('请选择原生 App 的会话记录。');
    }
    const links = this.links();
    if (links.some(l => l.codex.id === cx.nativeId || l.antigravity.id === ag.nativeId || l.thread === thread)) {
      throw Error('该会话已关联，请先断开原配对。');
    }
    const id = randomUUID();
    const dir = path.join(this.root, id);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const endpoint = (s: CanonicalSession) => ({ id: s.nativeId, title: s.title, file: s.sourceFilePath });
    const seed = (source: CanonicalSession, dest: ChatAgent) => {
      const selected = selectTurns(source.messages.filter(m =>
        !m.mirrored && (source.agent === 'codex' || !m.toolCalls?.length)));
      const offset = source.metadata.latestLogBytes;
      if (typeof offset !== 'number' || !offset || fs.statSync(source.sourceFilePath).size !== offset) {
        throw Error('会话正在更新，请等当前回复结束后再配对。');
      }
      const cursor = initialCursor(source.sourceFilePath, selected, offset);
      writePrivate(path.join(dir, dest + '.json'), JSON.stringify(cursor));
    };
    let uid: string | undefined;
    try {
      seed(cx, 'antigravity');
      seed(ag, 'codex');
      this.configure(true, () => {
        uid = this.chats.linkApps(id, workspace, [cx, ag], thread);
        writePrivate(this.index, pretty([...links, { id, workspace, thread: uid, codex: endpoint(cx), antigravity: endpoint(ag) }]));
      });
    } catch (e) {
      if (uid) this.chats.unlinkApps(uid, id);
      fs.rmSync(dir, { recursive: true, force: true });
      throw e;
    }
    return this.list();
  }

  disconnect(id: string) {
    const links = this.links();
    const link = links.find(l => l.id === id);
    if (!link || !/^[a-f0-9-]{36}$/.test(id)) throw Error('配对不存在。');
    const remove = () => writePrivate(this.index, pretty(links.filter(l => l.id !== id)));
    // Revocation must work even if the user has since edited hooks.json.
    remove();
    this.previews.delete(id + 'codex');
    this.previews.delete(id + 'antigravity');
    this.chats.unlinkApps(link.thread, id);
    for (const name of ['codex.json', 'antigravity.json', 'native-sync.json']) {
      fs.rmSync(path.join(this.root, id, name), { force: true });
    }
    if (links.length === 1) {
      try { this.configure(false, () => {}); }
      catch { throw Error('已断开互通。钩子配置发生变化，请在两端设置中移除残留的 Session Hub 钩子。'); }
    }
    return this.list();
  }
}
