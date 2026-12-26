import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { BridgeAgent, CanonicalSession, ChatAgent } from '../shared/ir';
import type { AppLinkStatus, PeerSyncStatus } from '../shared/types';
import { findExecutable, type PlatformPaths } from './paths';
import { shellQuotePosix, shellQuoteWinCmd } from './launcher';
import { NativeActivity } from './native-activity';
import { cursorFor, hookTurns, initialCursor, peerSources, selectTurns, writePrivate, type Cursor, type Link, type SourceCursor } from './native-hook';
import { validId } from './app-sidecar';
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
function receipt(agent: BridgeAgent, file: string, batch?: string) {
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
      if (agent === 'workbuddy') {
        if (row?.type !== 'message' || !Array.isArray(row.content)) continue;
        const text = row.content.map((part: { text?: string }) => part?.text).filter(Boolean).join('\n');
        if (!text) continue;
        if (row.role === 'user' && text.includes('data-role="hook"') && text.includes('同步批次 ' + batch)) recorded = true;
        if (row.role === 'assistant' && text.includes(batch)) replied = true;
        continue;
      }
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
  private root: string;
  private index: string;
  constructor(private paths: PlatformPaths, private chats: SharedChats) {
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

  private pending(link: Link, agent: BridgeAgent, cursor: Cursor) {
    if (cursor.moved) return;
    const sources = peerSources(link, agent);
    const keyParts: unknown[] = [];
    const jobs: Array<{ source: BridgeAgent; file: string; srcCursor: SourceCursor; point?: ReturnType<SharedChats['pendingCheckpoint']> }> = [];
    for (const source of sources) {
      const endpoint = link[source];
      if (!endpoint) continue;
      const srcCursor = cursorFor(cursor, agent, source);
      if (!srcCursor) continue;
      const peer: Cursor = JSON.parse(fs.readFileSync(path.join(this.root, link.id, source + '.json'), 'utf8'));
      if (peer.moved) return;
      const file = peer.ownLog ?? endpoint.file;
      const stat = fs.statSync(file);
      const point = source === 'workbuddy' ? undefined : this.chats.pendingCheckpoint(link, source, srcCursor.checkpointId);
      keyParts.push([source, file, stat.size, stat.ctimeMs, srcCursor.file, srcCursor.offset, srcCursor.anchor, srcCursor.seed?.length, point?.id]);
      jobs.push({ source, file, srcCursor, point });
    }
    const cacheKey = JSON.stringify(keyParts);
    const id = link.id + agent;
    const last = this.previews.get(id);
    if (last?.key === cacheKey) return last.count;
    let count = 0;
    for (const job of jobs) {
      count += hookTurns(job.source, job.file, { ...job.srcCursor }, job.point).length;
    }
    this.previews.set(id, { key: cacheKey, count });
    return count;
  }

  list(): AppLinkStatus[] {
    return this.links().map(link => {
      const { id, workspace, thread, codex, antigravity, workbuddy } = link;
      const status = (agent: BridgeAgent): PeerSyncStatus => {
        try {
          const cursor: Cursor = JSON.parse(fs.readFileSync(path.join(this.root, id, agent + '.json'), 'utf8'));
          const { seen, injected, error, batch, count, ownLog } = cursor;
          let pending: number | undefined;
          try {
            pending = this.pending(link, agent, cursor);
          } catch { /* A moving log is not proof of an empty queue. */ }
          const log = agent === 'codex'
            ? ownLog ?? codex.file
            : agent === 'workbuddy'
              ? ownLog ?? workbuddy!.file
              : antigravity.file;
          const trace = cursor.lastTrace && /^native-(codex|antigravity|workbuddy)-[a-f0-9-]{36}\.jsonl$/.test(cursor.lastTrace)
            && /^shared:[a-f0-9-]{36}$/i.test(thread)
            ? path.join(this.paths.hubDataDir, 'threads', thread.slice(7), 'traces', cursor.lastTrace) : undefined;
          return { seen, injected, error, batch, count, pending, trace: trace && fs.existsSync(trace) ? trace : undefined,
            ...receipt(agent, log, batch) };
        } catch { return { error: '本地同步状态不可读，请重新配对' }; }
      };
      return {
        id, workspace, thread,
        codex: { id: codex.id, title: codex.title },
        antigravity: { id: antigravity.id, title: antigravity.title },
        ...(workbuddy ? { workbuddy: { id: workbuddy.id, title: workbuddy.title } } : {}),
        status: {
          codex: status('codex'),
          antigravity: status('antigravity'),
          ...(workbuddy ? { workbuddy: status('workbuddy') } : {}),
        },
      };
    });
  }

  // Existing pairings keep the same command, permissions, cursors and queue.
  upgradeHooks() {
    if (this.links().length && readOptional(path.join(this.root, 'command.txt'))) this.installScripts();
  }

  private installScripts() {
    for (const name of ['message-text.js', 'tool-summary.js', 'tool-records.js', 'native-activity.js', 'native-hook.js']) {
      const code = fs.readFileSync(path.join(__dirname, name), 'utf8');
      const dest = path.join(this.root, name);
      if (readOptional(dest) !== code) writePrivate(dest, code);
    }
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

  private configureWorkBuddy(enable: boolean, commit: () => void) {
    const wb = settings(path.join(this.paths.workbuddyDir, 'settings.json'));
    const quote = process.platform === 'win32' ? shellQuoteWinCmd : shellQuotePosix;
    const node = findExecutable(['node']);
    const script = path.join(this.root, 'native-hook.js');
    const commandFile = path.join(this.root, 'command.txt');
    const previous = readOptional(commandFile);
    if (enable && !node) throw Error('运行本地钩子需要 Node.js，请安装 Node.js 后重新配对。');
    const command = quote(node ?? '') + ' ' + quote(script);
    const ours = (cmd: unknown) => typeof cmd === 'string' && (cmd === previous || cmd === command);
    if (wb.data.hooks !== undefined &&
        (!wb.data.hooks || typeof wb.data.hooks !== 'object' || Array.isArray(wb.data.hooks))) {
      throw Error('请检查 WorkBuddy settings.json 的 hooks 格式。');
    }
    const groups = wb.data.hooks?.UserPromptSubmit ?? [];
    if (!Array.isArray(groups)) throw Error('请检查 WorkBuddy settings.json 的 UserPromptSubmit 格式。');
    const rest = groups.filter((g: { hooks?: Array<{ command?: unknown }> }) => !(g?.hooks?.length === 1 && ours(g.hooks[0]?.command)));
    if (enable) {
      this.installScripts();
      rest.push({ hooks: [{ type: 'command', command, timeout: 5 }] });
      wb.data.hooks ??= {};
      wb.data.hooks.UserPromptSubmit = rest;
    } else {
      if (rest.length) {
        wb.data.hooks.UserPromptSubmit = rest;
      } else if (groups.length) {
        delete wb.data.hooks.UserPromptSubmit;
        if (wb.data.hooks && Object.keys(wb.data.hooks).length === 0) delete wb.data.hooks;
      }
    }
    const undo: Array<() => void> = [];
    try {
      if (JSON.stringify(JSON.parse(wb.original ?? '{}')) !== JSON.stringify(wb.data)) {
        fs.mkdirSync(path.dirname(wb.file), { recursive: true, mode: 0o700 });
        if (wb.original !== readOptional(wb.file) || (wb.original !== undefined && fs.lstatSync(wb.file).isSymbolicLink())) {
          throw Error('WorkBuddy 配置已变动或使用了符号链接，请检查 ' + wb.file);
        }
        if (wb.original !== undefined && !fs.existsSync(wb.file + '.before-session-hub')) {
          writePrivate(wb.file + '.before-session-hub', wb.original);
        }
        writePrivate(wb.file, pretty(wb.data));
        undo.push(() => wb.original === undefined ? fs.unlinkSync(wb.file) : writePrivate(wb.file, wb.original));
      }
      if (enable && !previous) writePrivate(commandFile, command);
      commit();
    } catch (error) {
      for (const restore of undo.reverse()) restore();
      throw error;
    }
  }

  private seedPeer(source: CanonicalSession, strictSize: boolean): SourceCursor {
    const selected = selectTurns(source.messages.filter(m =>
      !m.mirrored && (source.agent === 'codex' || source.agent === 'workbuddy' || !m.toolCalls?.length)));
    const offset = source.metadata.latestLogBytes;
    const size = fs.statSync(source.sourceFilePath).size;
    if (typeof offset !== 'number' || !offset || (strictSize ? size !== offset : size < offset)) {
      throw Error('会话正在更新，请等当前回复结束后再配对。');
    }
    const cursor = initialCursor(source.sourceFilePath, selected, offset);
    const last = source.messages.map(m => m.role === 'user' && !m.mirrored).lastIndexOf(true);
    cursor.seedActivity = new NativeActivity().collect(source.messages.slice(last + 1)).summary() || undefined;
    return cursor;
  }

  attachWorkBuddy(linkId: string, wb: CanonicalSession, cx: CanonicalSession, ag: CanonicalSession) {
    const links = this.links();
    const index = links.findIndex(l => l.id === linkId);
    if (index < 0 || !/^[a-f0-9-]{36}$/.test(linkId)) throw Error('配对不存在。');
    const link = links[index];
    if (link.workbuddy) throw Error('该互通配对已接入 WorkBuddy 会话。');
    if (!wb.workspacePath || wb.agent !== 'workbuddy' || wb.shared || !wb.userMessageCount || !/^[\w-]+$/.test(wb.nativeId)) {
      throw Error('请选择有项目目录的 WorkBuddy 原生主会话。');
    }
    if (fs.realpathSync(wb.workspacePath) !== link.workspace) {
      throw Error('仅允许同一项目目录的 WorkBuddy 会话接入互通。');
    }
    if (!fs.realpathSync(wb.sourceFilePath).startsWith(fs.realpathSync(this.paths.workbuddyProjectsDir) + path.sep)) {
      throw Error('请选择原生 WorkBuddy 的会话记录。');
    }
    if (links.some(l => l.workbuddy?.id === wb.nativeId)) {
      throw Error('该 WorkBuddy 会话已接入其他互通配对。');
    }

    const dir = path.join(this.root, linkId);
    const cxFile = path.join(dir, 'codex.json');
    const agFile = path.join(dir, 'antigravity.json');
    const wbFile = path.join(dir, 'workbuddy.json');
    const oldCx = readOptional(cxFile);
    const oldAg = readOptional(agFile);
    if (!oldCx || !oldAg) throw Error('现有互通状态不可读，请重新配对。');

    const wbSeed = this.seedPeer(wb, false);
    const cxSeed = this.seedPeer(cx, false);
    const agSeed = this.seedPeer(ag, false);

    const nextCx: Cursor = { ...JSON.parse(oldCx), peers: { ...(JSON.parse(oldCx).peers ?? {}), workbuddy: wbSeed } };
    const nextAg: Cursor = { ...JSON.parse(oldAg), peers: { ...(JSON.parse(oldAg).peers ?? {}), workbuddy: wbSeed } };
    const wbCursor: Cursor = {
      file: cxSeed.file,
      offset: cxSeed.offset,
      anchor: cxSeed.anchor,
      peers: { codex: cxSeed, antigravity: agSeed },
    };

    const nextLink: Link = {
      ...link,
      workbuddy: { id: wb.nativeId, title: wb.title, file: wb.sourceFilePath },
    };
    const nextLinks = links.map((l, i) => (i === index ? nextLink : l));

    try {
      writePrivate(wbFile, JSON.stringify(wbCursor));
      writePrivate(cxFile, JSON.stringify(nextCx));
      writePrivate(agFile, JSON.stringify(nextAg));
      this.configureWorkBuddy(true, () => {
        this.chats.linkWorkBuddy(link.thread, linkId, wb);
        writePrivate(this.index, pretty(nextLinks));
      });
    } catch (e) {
      fs.rmSync(wbFile, { force: true });
      writePrivate(cxFile, oldCx);
      writePrivate(agFile, oldAg);
      throw e;
    }

    this.previews.delete(linkId + 'codex');
    this.previews.delete(linkId + 'antigravity');
    this.previews.delete(linkId + 'workbuddy');
    return this.list();
  }

  detachWorkBuddy(linkId: string) {
    const links = this.links();
    const index = links.findIndex(l => l.id === linkId);
    if (index < 0 || !/^[a-f0-9-]{36}$/.test(linkId)) throw Error('配对不存在。');
    const link = links[index];
    if (!link.workbuddy) return this.list();
    const wbId = link.workbuddy.id;
    const updated: Link = {
      id: link.id,
      thread: link.thread,
      workspace: link.workspace,
      codex: link.codex,
      antigravity: link.antigravity,
    };
    const nextLinks = links.map((l, i) => (i === index ? updated : l));
    writePrivate(this.index, pretty(nextLinks));

    const dir = path.join(this.root, linkId);
    fs.rmSync(path.join(dir, 'workbuddy.json'), { force: true });
    for (const peerName of ['codex.json', 'antigravity.json']) {
      const p = path.join(dir, peerName);
      const raw = readOptional(p);
      if (!raw) continue;
      try {
        const cur: Cursor = JSON.parse(raw);
        if (cur.peers?.workbuddy) {
          delete cur.peers.workbuddy;
          if (Object.keys(cur.peers).length === 0) delete cur.peers;
          writePrivate(p, JSON.stringify(cur));
        }
      } catch { /* ignore */ }
    }
    this.previews.delete(linkId + 'codex');
    this.previews.delete(linkId + 'antigravity');
    this.previews.delete(linkId + 'workbuddy');
    this.chats.unlinkWorkBuddy(link.thread, linkId, 'workbuddy:' + wbId);

    if (!nextLinks.some(l => l.workbuddy)) {
      try { this.configureWorkBuddy(false, () => {}); }
      catch { throw Error('已移除 WorkBuddy 互通。配置文件已变化，请在 ~/.workbuddy/settings.json 中移除残留的 Session Hub 钩子。'); }
    }
    return this.list();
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
      // First contact gets the latest native task, never a replay of every old tool.
      const last = source.messages.map(m => m.role === 'user' && !m.mirrored).lastIndexOf(true);
      cursor.seedActivity = new NativeActivity().collect(source.messages.slice(last + 1)).summary() || undefined;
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
    const remaining = links.filter(l => l.id !== id);
    const remove = () => writePrivate(this.index, pretty(remaining));
    // Revocation must work even if the user has since edited hooks.json.
    remove();
    this.previews.delete(id + 'codex');
    this.previews.delete(id + 'antigravity');
    this.previews.delete(id + 'workbuddy');
    this.chats.unlinkApps(link.thread, id);
    for (const name of ['codex.json', 'antigravity.json', 'workbuddy.json', 'native-sync.json']) {
      fs.rmSync(path.join(this.root, id, name), { force: true });
    }
    if (link.workbuddy && !remaining.some(l => l.workbuddy)) {
      try { this.configureWorkBuddy(false, () => {}); }
      catch { /* Report combined error if primary uninstall also fails */ }
    }
    if (links.length === 1) {
      try { this.configure(false, () => {}); }
      catch { throw Error('已断开互通。钩子配置发生变化，请在两端设置中移除残留的 Session Hub 钩子。'); }
    }
    return this.list();
  }
}
