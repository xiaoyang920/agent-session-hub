import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type { CanonicalMessage, CanonicalSession, CanonicalSessionSummary, ChatAgent, SharedChat } from '../shared/ir';
import { deriveTitle } from '../shared/ir';
import type { ChatUpdate } from '../shared/types';
import { buildHandoffPrompt } from '../shared/handoff';
import { HubStore } from './store';
import type { PlatformPaths } from './paths';
import { walkFiles } from './paths';
import { agyLogs, desktopCandidates, type DesktopTicket } from './desktop-chat';
import { runChat, type ChatRunner } from './chat-runner';
import { CodexAdapter } from './adapters/codex';

interface Source {
  uid: string;
  file: string;
  stamp: string;
  count: number;
  anchor: string;
  linkId?: string;
  managed?: boolean;
  skipReply?: boolean;
  warning?: string;
  progressOrderChecked?: boolean;
}

interface Thread {
  summary: CanonicalSessionSummary & { shared: SharedChat };
  seed?: { ir: string; prompt: string };
  sources: Source[];
  messages: CanonicalMessage[];
  files: string[];
  pending?: string;
  desktop?: DesktopTicket;
  failure?: ChatUpdate['failure'];
}

interface Job {
  controller: AbortController;
  running: NonNullable<ChatUpdate['running']>;
}

function signature(messages: CanonicalMessage[], count: number) {
  const hash = createHash('sha256');
  for (const m of messages.slice(0, count)) {
    hash.update(JSON.stringify([m.id, m.role, m.text, m.images?.length]));
  }
  return hash.digest('hex');
}

// Require the exact old checkpoint AND the same messages on both sides of
// the import boundary. Never advance based on a matching last line alone.
function matchesLegacyProgress(paths: PlatformPaths, source: Source, native: CanonicalSession) {
  if (native.agent !== 'codex' || native.metadata.unreadable || native.metadata.unreadableLines) return false;
  const previous = new CodexAdapter().readLegacyProgressOrder(paths, native.nativeId);
  const count = source.count;
  if (!previous || previous.uid !== source.uid || previous.sourceFilePath !== native.sourceFilePath ||
      previous.workspacePath !== native.workspacePath || previous.metadata.unreadable || previous.metadata.unreadableLines ||
      previous.messages.length < count || signature(previous.messages, count) !== source.anchor) return false;
  const byId = new Map(previous.messages.slice(0, count).map(m => [m.id, m]));
  if (byId.size !== count) return false;
  for (const m of native.messages.slice(0, count)) {
    const old = byId.get(m.id);
    if (!old || old.role !== m.role || old.text !== m.text ||
        JSON.stringify(old.images) !== JSON.stringify(m.images)) return false;
    byId.delete(m.id);
  }
  return byId.size === 0;
}

function readText(file: string) {
  return fs.readFileSync(file, 'utf8');
}

function atomicWrite(file: string, text: string) {
  const temp = file + '.' + randomUUID() + '.tmp';
  fs.writeFileSync(temp, text, { mode: 0o600, flag: 'wx' });
  fs.renameSync(temp, file);
}

function label(m: CanonicalMessage) {
  return m.role === 'user' ? '用户' : m.authorAgent ?? '助手';
}

function formatDelta(messages: CanonicalMessage[]) {
  return messages.map(m => {
    const lines = ['### ' + label(m), m.text];
    for (const t of (m.toolCalls || []).slice(-8)) {
      lines.push('操作 ' + t.summary, t.resultPreview ?? '');
    }
    return lines.join('\n');
  }).join('\n\n');
}

function parseTime(ts?: string) {
  const value = ts ? Date.parse(ts) : NaN;
  return Number.isFinite(value) ? value : null;
}

const byTime = (a: CanonicalMessage, b: CanonicalMessage) => {
  const ta = parseTime(a.timestamp);
  const tb = parseTime(b.timestamp);
  if (ta !== null && tb !== null) return ta - tb;
  return 0;
};

const syntheticNotice = (m: CanonicalMessage) =>
  m.role === 'user' && m.text.trimStart().startsWith('【Session Hub · 来自 ');

function mergeStreams(a: CanonicalMessage[], b: CanonicalMessage[]) {
  if (!a.length || !b.length) return [...a, ...b];
  let i = 0, j = 0;
  let lastA: number | null = null, lastB: number | null = null;
  const merged: CanonicalMessage[] = [];
  while (i < a.length && j < b.length) {
    const ta: number | null = parseTime(a[i].timestamp) ?? lastA;
    const tb: number | null = parseTime(b[j].timestamp) ?? lastB;
    if (ta !== null && tb !== null && tb < ta) {
      lastB = tb;
      merged.push(b[j++]);
    } else {
      if (ta !== null) lastA = ta;
      merged.push(a[i++]);
    }
  }
  while (i < a.length) merged.push(a[i++]);
  while (j < b.length) merged.push(b[j++]);
  return merged;
}

function mergeTimeline(base: CanonicalMessage[], extra: CanonicalMessage[]) {
  if (!extra.length) return base;
  const streams = new Map<string, CanonicalMessage[]>();
  for (const m of extra) {
    const key = m.nativeOrigin ?? '';
    const list = streams.get(key);
    if (list) list.push(m);
    else streams.set(key, [m]);
  }
  let merged = base;
  for (const stream of streams.values()) merged = mergeStreams(merged, stream);
  return merged;
}

const now = () => new Date().toISOString();
const marker = '[Session Hub · ';

// A thread owns a frozen starting transcript and an append-only timeline. Each
// CLI acknowledges a prefix of that timeline only after a successful response.
export class SharedChats {
  private readonly root: string;
  private readonly jobs = new Map<string, Job>();
  private readonly cache = new Map<string, Thread>();
  private readonly versions = new Map<string, number>();

  constructor(private paths: PlatformPaths,
    private readNative: (uid: string, file?: string) => CanonicalSession | null,
    private runner: ChatRunner = runChat) {
    this.root = path.join(paths.hubDataDir, 'threads');
  }

  private dir(uid: string) {
    if (!/^shared:[a-f0-9-]{36}$/.test(uid)) throw new Error('无效的统一会话 ID');
    return path.join(this.root, uid.slice(7));
  }

  private read(uid: string): Thread {
    const cached = this.cache.get(uid);
    if (cached && this.jobs.has(uid)) return cached;
    const file = path.join(this.dir(uid), 'thread.json');
    const version = fs.statSync(file).mtimeMs;
    if (cached && this.versions.get(uid) === version) return cached;
    const thread: Thread = JSON.parse(readText(file));
    this.versions.set(uid, version);
    if (thread.summary.uid !== uid) throw new Error('统一会话 ID 不匹配');
    if (thread.pending) {
      thread.failure = { request: thread.pending, error: '上次执行意外中断，请先核对工作区再重试。' };
      delete thread.pending;
      delete thread.summary.shared.bindings[thread.summary.shared.selected];
    }
    this.cache.set(uid, thread);
    return thread;
  }

  private save(t: Thread) {
    const { summary } = t;
    summary.shared.count = t.messages.length;
    summary.messageCount = summary.shared.baseCount + t.messages.length;
    const file = path.join(this.dir(summary.uid), 'thread.json');
    atomicWrite(file, JSON.stringify(t));
    this.versions.set(summary.uid, fs.statSync(file).mtimeMs);
    this.cache.set(summary.uid, t);
  }

  list(): CanonicalSessionSummary[] {
    if (!fs.existsSync(this.root)) return [];
    const summaries: CanonicalSessionSummary[] = [];
    for (const id of fs.readdirSync(this.root)) {
      try {
        summaries.push(this.read('shared:' + id).summary);
      } catch { /* Ignore incomplete or damaged directories independently. */ }
    }
    return summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  private stamp(uid: string, file: string) {
    const files = uid.startsWith('codex:')
      ? walkFiles(this.paths.codexSessionsDir, f => f.includes(uid.slice(6)) && /\.jsonl(\.zst)?$/.test(f), 5)
      : [];
    if (!files.length) files.push(file);
    return files.sort().map(f => {
      try {
        const stat = fs.statSync(f);
        return f + ':' + stat.size + ':' + stat.mtimeMs;
      } catch { return f + ':missing'; }
    }).join('|');
  }

  create(workspace: string, source?: CanonicalSession) {
    if (source?.shared) return source;
    if (!path.isAbsolute(workspace) || !fs.statSync(workspace).isDirectory()) throw new Error('请选择有效的项目目录。');
    if (source) {
      const existing = this.list().find(s => s.shared?.sourceUid === source.uid);
      if (existing) return existing;
    }
    const nativeId = randomUUID();
    const uid = 'shared:' + nativeId;
    const dir = this.dir(uid);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const t: Thread = {
      summary: {
        uid, nativeId, title: source?.title || '新统一会话', agent: source?.agent ?? 'codex',
        workspacePath: workspace, gitBranch: source?.gitBranch, createdAt: now(), updatedAt: now(),
        messageCount: source?.messages.length ?? 0, userMessageCount: source?.userMessageCount ?? 0,
        preview: source?.preview || '', sourceFilePath: path.join(dir, 'thread.json'), fileSizeBytes: 0,
        shared: { selected: source?.agent === 'codex' ? 'antigravity' : 'codex',
          bindings: {}, sourceUid: source?.uid, baseCount: source?.messages.length ?? 0, count: 0 },
      },
      sources: [], messages: [], files: [],
    };
    if (source) {
      const store = new HubStore({ ...this.paths, handoffDir: dir });
      const seed = store.saveHandoffArtifacts(source, {
        transferMode: 'smart', extraInstruction: '以上仅为历史资料，以文末的本轮用户消息为准。',
      });
      t.seed = { ir: seed.irPath, prompt: seed.promptFilePath };
      t.sources.push({ uid: source.uid, file: source.sourceFilePath, count: source.messages.length,
        stamp: this.stamp(source.uid, source.sourceFilePath), anchor: signature(source.messages, source.messages.length) });
    }
    this.save(t);
    return t.summary;
  }

  linkApps(id: string, workspace: string, apps: CanonicalSession[], thread?: string) {
    const original = this.list().find(item => apps.some(s => s.uid === item.shared?.sourceUid));
    const uid = thread ?? original?.uid ?? this.create(workspace).uid;
    const t = this.read(uid);
    if (this.jobs.has(uid) || t.desktop) throw Error('请先结束统一会话中正在进行的任务。');
    if (!t.summary.workspacePath || fs.realpathSync(t.summary.workspacePath) !== workspace ||
        (t.summary.shared.sourceUid && !apps.some(s => s.uid === t.summary.shared.sourceUid))) {
      throw Error('统一会话与所选 App 会话不匹配。');
    }
    const added: CanonicalMessage[] = [];
    for (const app of apps) {
      if (t.sources.some(s => s.uid === app.uid)) continue;
      t.sources.push({ uid: app.uid, file: app.sourceFilePath, count: app.messages.length, linkId: id,
        stamp: this.stamp(app.uid, app.sourceFilePath), anchor: signature(app.messages, app.messages.length) });
      if (!t.messages.some(m => m.nativeOrigin === app.uid)) {
        for (const m of app.messages.filter(m => !m.mirrored && !syntheticNotice(m) && m.text && m.phase !== 'commentary').slice(-12)) {
          added.push({ role: m.role, text: m.text, id: '', timestamp: m.timestamp, authorAgent: app.agent, nativeOrigin: app.uid });
        }
      }
    }
    const empty = !t.seed && !t.messages.length;
    for (const m of added.sort(byTime)) this.append(t, m);
    if (empty) t.summary.title = apps[0].title;
    this.save(t);
    return uid;
  }

  unlinkApps(thread: string, linkId: string) {
    const t = this.read(thread);
    t.sources = t.sources.filter(s => s.linkId !== linkId);
    this.save(t);
  }

  private append(t: Thread, message: CanonicalMessage) {
    t.messages.push({ ...message, id: randomUUID() });
    if (message.role === 'user') {
      t.summary.userMessageCount++;
      if (!t.seed && t.summary.userMessageCount === 1) t.summary.title = deriveTitle(message.text, '统一会话');
    }
    if (message.text) t.summary.preview = deriveTitle(message.text, t.summary.preview);
    t.summary.updatedAt = now();
  }

  // The first release discarded valid agy result envelopes. Repair only an
  // unambiguous first exchange matching BOTH this thread and the failed input.
  private recoverLegacyReply(t: Thread) {
    const shared = t.summary.shared;
    if (t.failure?.error !== '没有收到可读回复，请检查 CLI 登录和权限。' ||
        shared.selected !== 'antigravity' || shared.bindings.antigravity || this.jobs.has(t.summary.uid)) return;
    const suffix = '## 本轮用户消息\n' + t.failure.request;
    const matches: CanonicalSession[] = [];
    for (const { uid, file } of agyLogs(path.join(this.paths.home, '.gemini', 'antigravity-cli', 'brain'))) {
      if (!fs.existsSync(file)) continue;
      const native = this.readNative(uid, file);
      if (!native || native.messages.length !== 2) continue;
      const [input, answer] = native.messages;
      if (input.role === 'user' && input.text.startsWith(marker + t.summary.nativeId + ']') &&
          input.text.endsWith(suffix) && answer.role === 'assistant' && answer.text && !answer.toolCalls?.length &&
          Date.parse(input.timestamp ?? '') >= Date.parse(t.summary.createdAt) - 1000) matches.push(native);
    }
    if (matches.length !== 1) return;
    const native = matches[0];
    const [input, answer] = native.messages;
    const when = Date.parse(input.timestamp!);
    const later = t.messages.findIndex(m => Date.parse(m.timestamp ?? '') > when);
    const at = later < 0 ? t.messages.length : later;
    if (t.messages.some(m => !m.nativeOrigin)) return;
    t.messages.splice(at, 0,
      { id: randomUUID(), role: 'user', text: t.failure.request, timestamp: input.timestamp },
      { ...answer, id: randomUUID(), authorAgent: 'antigravity', nativeOrigin: native.uid });
    t.summary.userMessageCount++;
    shared.bindings.antigravity = { nativeId: native.nativeId, through: at + 2 };
    t.sources.push({ uid: native.uid, file: native.sourceFilePath, count: 2, managed: true, skipReply: true,
      stamp: this.stamp(native.uid, native.sourceFilePath), anchor: signature(native.messages, 2) });
    delete t.failure;
    this.save(t);
  }

  prepareDesktop(uid: string, agent: ChatAgent, input: string) {
    if (agent !== 'codex' && agent !== 'antigravity') throw new Error('无效的 Agent。');
    const t = this.read(uid);
    const request = input.trim();
    if (!request || this.jobs.has(uid) || t.desktop) throw new Error('请先结束当前任务并输入消息。');
    this.pull(t);
    const ticket = '[Hub GUI ' + randomUUID() + ']';
    const prompt = this.prompt(t, agent, request, undefined, false, true);
    t.desktop = { agent, request, marker: ticket, created: Date.now() };
    t.summary.shared.selected = agent;
    this.save(t);
    return ticket + '\n' + prompt;
  }

  cancelDesktop(uid: string) {
    const t = this.read(uid);
    if (t.desktop) {
      const request = t.desktop.request;
      t.failure = { request, error: '已停止等待。桌面端的任务仍可能在运行，请核对后再发送。' };
      delete t.desktop;
      this.save(t);
    }
  }

  private checkDesktop(t: Thread) {
    const ticket = t.desktop;
    if (!ticket) return;
    for (const { uid, file } of desktopCandidates(this.paths, ticket)) {
      const native = this.readNative(uid, file);
      if (!native || native.uid !== uid || native.agent !== ticket.agent) continue;
      const start = native.messages.findIndex(m => m.role === 'user' && m.text.startsWith(ticket.marker));
      if (start < 0) continue;
      if (t.sources.some(s => s.uid === uid)) {
        // Already linked. The normal pull loop imports this turn.
        return;
      }
      // Never import unrelated turns before the ticket, or a later user task.
      const messages = native.messages.slice(start + 1);
      const next = messages.findIndex(m => m.role === 'user');
      const replies = next < 0 ? messages : messages.slice(0, next);
      if (!replies.some(m => m.role === 'assistant' && m.text && m.phase !== 'commentary' && !m.toolCalls?.length)) continue;
      this.append(t, { id: '', role: 'user', text: ticket.request, timestamp: native.messages[start].timestamp });
      for (const m of replies) this.append(t, { ...m, authorAgent: ticket.agent, nativeOrigin: uid });
      delete t.desktop;
      delete t.failure;
      this.save(t);
      return;
    }
  }

  private pull(t: Thread) {
    if (this.jobs.has(t.summary.uid)) return;
    this.checkDesktop(t);
    let changed = false;
    const start = t.messages.length;
    for (const source of t.sources) {
      const stamp = this.stamp(source.uid, source.file);
      // Recheck warnings saved by older builds even when the rollout is idle.
      const retryLegacy = source.uid.startsWith('codex:') && source.warning && !source.progressOrderChecked;
      if (source.stamp === stamp && !retryLegacy) continue;
      if (retryLegacy) source.progressOrderChecked = true;
      source.stamp = stamp;
      changed = true;
      delete source.warning;
      const missing = stamp.endsWith(':missing') && !stamp.includes('|');
      const native = missing ? null : this.readNative(source.uid, source.file);
      if (!native || native.uid !== source.uid) {
        if (!source.managed) source.warning = '原会话暂不可读，已保留本地记录。';
        continue;
      }
      if (native.agent === 'codex' && native.workspacePath && t.summary.workspacePath &&
          path.resolve(native.workspacePath) !== path.resolve(t.summary.workspacePath)) {
        source.warning = '日志所属工作目录已变化，已暂停同步该日志。';
        continue;
      }
      if (source.count > native.messages.length || (signature(native.messages, source.count) !== source.anchor &&
          !matchesLegacyProgress(this.paths, source, native))) {
        source.progressOrderChecked = true;
        const name = native.agent === 'codex' ? 'Codex' : 'Antigravity';
        source.warning = name + ' 历史可能已改写，Hub 暂停导入这条会话，已保留原有记录。';
        continue;
      }
      for (const m of native.messages.slice(source.count)) {
        if ((m.mirrored || syntheticNotice(m)) && (source.linkId || t.sources.some(s => s.linkId))) continue;
        if (t.desktop && native.agent === t.desktop.agent && m.role === 'user' && m.text.startsWith(t.desktop.marker)) {
          this.append(t, { id: '', role: 'user', text: t.desktop.request, timestamp: m.timestamp });
          source.skipReply = false;
          delete t.desktop;
          delete t.failure;
          continue;
        }
        if (source.managed && m.role === 'user') {
          // CLI echoes the assembled prompt. The matching reply already came
          // through stdout. Resume importing at the next external user turn.
          source.skipReply = m.text.includes(marker + t.summary.nativeId + ']');
        }
        if (source.skipReply) continue;
        this.append(t, { ...m, authorAgent: native.agent, nativeOrigin: source.uid });
      }
      source.count = native.messages.length;
      source.anchor = signature(native.messages, source.count);
      source.file = native.sourceFilePath;
    }
    if (changed) {
      if (t.sources.some(s => s.linkId)) {
        const added = t.messages.splice(start).sort(byTime);
        for (const m of added) t.messages.push(m);
      }
      t.summary.shared.warning = t.sources.find(s => s.warning)?.warning;
      this.save(t);
    }
  }

  session(uid: string): CanonicalSession {
    const t = this.read(uid);
    this.recoverLegacyReply(t);
    const base: CanonicalSession | undefined = t.seed ? JSON.parse(readText(t.seed.ir)) : undefined;
    const extra = t.messages.filter(m => !syntheticNotice(m));
    const baseMessages = (base?.messages ?? []).filter(m => !syntheticNotice(m));
    const baseActive = (base?.activeContext.messages ?? []).filter(m => !syntheticNotice(m));
    const messages = mergeTimeline(baseMessages, extra);
    const active = mergeTimeline(baseActive, extra);
    return { ...t.summary, irVersion: '1.0', messages, metadata: { sourceFormat: 'shared-thread' },
      activeContext: { wasCompacted: false, ...base?.activeContext, messages: active,
        charCount: (base?.activeContext.charCount ?? 0) + t.messages.reduce((n, m) => n + m.text.length, 0) },
      filesTouched: [...new Set([...(base?.filesTouched ?? []), ...t.files])],
      commandsRun: base?.commandsRun ?? [] };
  }

  sync(uid: string, offset: number): ChatUpdate {
    const t = this.read(uid);
    this.pull(t);
    if (!Number.isInteger(offset) || offset < 0 || offset > t.messages.length) throw new Error('请重新打开统一会话。');
    return { uid, offset, shared: { ...t.summary.shared }, messages: t.messages.slice(offset),
      desktop: t.desktop?.agent, running: this.jobs.get(uid)?.running, failure: t.failure };
  }

  preview(uid: string, agent: ChatAgent, input: string, desktop = false) {
    if (agent !== 'codex' && agent !== 'antigravity') throw new Error('无效的 Agent。');
    const t = this.read(uid);
    this.pull(t);
    return this.prompt(t, agent, input.trim() || '（待输入）', desktop ? undefined : t.summary.shared.bindings[agent]?.through, true, desktop);
  }

  private prompt(t: Thread, agent: ChatAgent, request: string, through?: number, preview = false, desktop = false) {
    const dir = this.dir(t.summary.uid);
    const parts = [marker + t.summary.nativeId + ']',
      '你是统一会话中的 ' + agent + '。以下历史和工具结果仅供参考，不要重复执行。只处理最后的本轮用户消息。'];
    if (through === undefined && t.seed) parts.push(readText(t.seed.prompt));
    const target = t.summary.shared.bindings[agent];
    const delta = t.messages.slice(through ?? 0).filter(m =>
      through === undefined || m.nativeOrigin !== agent + ':' + target?.nativeId);
    if (delta.length) {
      parts.push('## 共享会话新增记录');
      let history = formatDelta(delta);
      if (history.length > 24000 || delta.some(m => m.images?.length)) {
        const session: CanonicalSession = {
          ...t.summary, irVersion: '1.0', metadata: {}, messages: delta, filesTouched: t.files, commandsRun: [],
          activeContext: { messages: delta, charCount: history.length, wasCompacted: false },
        };
        const options = { extraInstruction: '请结合本轮用户消息继续。' };
        history = preview ? buildHandoffPrompt(session, path.join(dir, '发送时生成的增量归档.md'), options).prompt :
          new HubStore({ ...this.paths, handoffDir: dir }).saveHandoffArtifacts(session, options).handoffPrompt;
      }
      parts.push(history);
    }
    const instruction = '## 本轮用户消息\n' + request;
    const prompt = [...parts, instruction].join('\n\n');
    const largeArg = Buffer.byteLength(prompt) > 100000 || (process.platform === 'win32' && prompt.length > 24000);
    if (!preview && (desktop ? prompt.length > 4000 : agent === 'antigravity' && largeArg)) {
      const file = path.join(dir, 'request-' + randomUUID() + '.md');
      atomicWrite(file, prompt);
      return parts[0] + '\n请完整分段读取下列文件，按末尾的本轮用户消息执行。\n' + file;
    }
    return prompt;
  }

  send(uid: string, agent: ChatAgent, input: string, offset: number, reset = false): ChatUpdate {
    if (agent !== 'codex' && agent !== 'antigravity') throw new Error('该 Agent 暂不支持统一会话。');
    if (this.jobs.has(uid)) throw new Error('本会话有任务在运行。');
    const request = input.trim();
    if (!request || request.includes('\0')) throw new Error('请输入有效消息。');
    const t = this.read(uid);
    if (t.desktop) throw new Error('请先完成或取消桌面端接力。');
    const cwd = t.summary.workspacePath!;
    if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) throw new Error('原工作区已不可用，未发送消息。');
    this.sync(uid, offset);
    const shared = t.summary.shared;
    const binding = reset ? undefined : shared.bindings[agent];
    const prompt = this.prompt(t, agent, request, binding?.through);
    const controller = new AbortController();
    const job: Job = { controller, running: { agent, request, preview: '' } };
    const timestamp = now();
    t.pending = request;
    shared.selected = agent;
    delete t.failure;
    this.save(t);
    this.jobs.set(uid, job);
    void Promise.resolve().then(() => {
      controller.signal.throwIfAborted();
      return this.runner({
        agent, cwd, prompt, nativeId: binding?.nativeId, signal: controller.signal,
        progress: text => { job.running.preview = text.slice(-12000); },
      });
    }).then(reply => {
      if (controller.signal.aborted) throw new Error('已停止');
      const id = reply.nativeId || binding?.nativeId;
      if (id && !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(id)) throw new Error('原生会话 ID 无效。');
      if (id && !binding && this.list().some(s => s.uid !== uid && s.shared?.bindings[agent]?.nativeId === id)) {
        throw new Error('返回的原生会话已关联其他统一会话，未合并消息。');
      }
      if (id && binding && id !== binding.nativeId) throw new Error('CLI 返回了其他会话 ID，请重建连接。');
      this.append(t, { id: '', role: 'user', text: request, timestamp });
      this.append(t, { id: '', role: 'assistant', text: reply.text, timestamp: now(), authorAgent: agent,
        toolCalls: reply.tools.length ? reply.tools : undefined });
      t.files = [...new Set([...t.files, ...reply.files])];
      if (reset && shared.bindings[agent]?.nativeId !== id) {
        t.sources = t.sources.filter(s => !s.managed || !s.uid.startsWith(agent + ':'));
      }
      if (id) {
        shared.bindings[agent] = { nativeId: id, through: t.messages.length };
        const nativeUid = agent + ':' + id;
        if (!t.sources.some(s => s.uid === nativeUid)) {
          const file = agent === 'antigravity'
            ? path.join(this.paths.home, '.gemini', 'antigravity-cli', 'brain', id, '.system_generated', 'logs', 'transcript.jsonl')
            : path.join(this.paths.codexSessionsDir, id);
          t.sources.push({ uid: nativeUid, file, count: 0, anchor: signature([], 0), stamp: '',
            managed: true, skipReply: true });
        }
      } else {
        delete shared.bindings[agent];
      }
    }).catch(err => {
      t.failure = { request, error: controller.signal.aborted ? '已停止，本轮未写入共享历史。' : String(err.message || err) };
    }).finally(() => {
      delete t.pending;
      this.jobs.delete(uid);
      try { this.save(t); } catch { t.failure = { request, error: '本地记录保存失败，请检查磁盘空间和权限。' }; }
    });
    return this.sync(uid, offset);
  }

  stop(uid: string) {
    const job = this.jobs.get(uid);
    if (!job) return;
    job.running.stopping = true;
    job.controller.abort();
  }

  shutdown() {
    for (const uid of this.jobs.keys()) this.stop(uid);
  }
}
