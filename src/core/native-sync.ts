import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import initSqlJs, { type SqlJsStatic } from 'sql.js';
import type { ChatAgent } from '../shared/ir';
import type { NativeSyncStatus } from '../shared/types';
import { walkFiles, type PlatformPaths } from './paths';
import { querySqliteReadOnly } from './sqlite-reader';
import { readCatalog, ensureOffline } from './native-antigravity';
import { agRecords, codexRecords, appendRecords, mirrorId, type Checkpoint } from './native-records';
import { initialCursor, selectTurns, type Link, writePrivate, type PendingContext } from './native-hook';

const agents = ['codex', 'antigravity'] as const;
const zeros = () => ({ codex: 0, antigravity: 0 });
const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
class ChangingFiles extends Error {
  constructor() { super('原生记录正在更新，等文件稳定后自动重新核对。'); }
}
const conflict = '配对、目录或原生记录已变化，等待重新核对。';
interface State {
  binding: string;
  base: Record<ChatAgent, number>;
  prefix: Record<ChatAgent, Checkpoint>;
  context: Partial<Record<ChatAgent, PendingContext>>;
  status: NativeSyncStatus;
}
function binding(link: Link) {
  return JSON.stringify([link.id, link.workspace, link.codex.id, link.codex.file, link.antigravity.id, link.antigravity.file]);
}

export function appExited(agent: ChatAgent) {
  if (process.platform !== 'darwin') return false;
  const names = execFileSync('/bin/ps', ['-axo', 'comm='], { encoding: 'utf8', timeout: 2000, stdio: ['ignore','pipe','ignore'] });
  if (!names.trim()) throw Error('无法确认 App 是否已退出。');
  const pattern = agent === 'codex' ? /^(codex|chatgpt|codex-app-server)$/i :
    /^(antigravity|agy|language_server(?:_macos_\w+)?)$/i;
  return !names.split('\n').some(name => pattern.test(path.basename(name.trim())));
}

function stamp(file: string) {
  const s = fs.lstatSync(file, { bigint: true });
  if (!s.isFile() || s.nlink !== 1n || fs.realpathSync(file) !== file ||
      (process.getuid && BigInt(process.getuid()) !== s.uid)) throw Error(conflict);
  return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join('/');
}
function staged(file: string, data: Buffer, guard: () => void) {
  const tmp = path.join(path.dirname(file), '.hub-' + randomUUID() + '.tmp');
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    try { fs.writeFileSync(fd, data); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    guard();
    fs.renameSync(tmp, file);
  } finally { fs.rmSync(tmp, { force: true }); }
}

export class NativeSync {
  private readonly agRoot: string;
  private stable = new Map<string, { key: string; done: boolean; scanned?: boolean }>();
  private busy = false;

  constructor(private paths: PlatformPaths, private exited = appExited) {
    this.agRoot = path.dirname(paths.antigravityBrainDir);
  }

  private stateFile(link: Link) {
    if (![link.id, link.codex.id, link.antigravity.id].every(id => uuid.test(id))) throw Error(conflict);
    return path.join(this.paths.hubDataDir, 'bridge', link.id, 'native-sync.json');
  }

  snapshot(link: Link): Pick<State, 'status' | 'context'> | undefined {
    if (!uuid.test(link.id) || !fs.existsSync(path.join(this.paths.hubDataDir, 'bridge', link.id, 'native-sync.json'))) return;
    try {
      const state: State = JSON.parse(fs.readFileSync(this.stateFile(link), 'utf8'));
      if (state.binding !== binding(link) || !state.status?.pending || !state.status.written || !state.context) throw Error(conflict);
      if (!this.stable.get(link.id)?.scanned) state.status.checking = true;
      return { status: state.status, context: state.context };
    } catch {
      return { context: {}, status: { pending: zeros(), written: zeros(), error: '同步状态不可用，请关闭同步并核对配对记录。' } };
    }
  }

  status(link: Link) {
    return this.snapshot(link)?.status;
  }

  private files(link: Link) {
    const codex = link.codex.file;
    const antigravity = path.join(this.agRoot, 'conversations', link.antigravity.id + '.db');
    if (!codex.startsWith(this.paths.codexSessionsDir + path.sep) || !codex.endsWith(link.codex.id + '.jsonl') ||
        link.antigravity.file !== path.join(this.paths.antigravityBrainDir, link.antigravity.id, '.system_generated/logs/transcript.jsonl') ||
        fs.realpathSync(link.workspace) !== link.workspace) throw Error(conflict);
    const dir = path.dirname(this.stateFile(link));
    if (fs.realpathSync(dir) !== dir) throw Error(conflict);
    for (const a of agents) {
      const cursor = JSON.parse(fs.readFileSync(path.join(dir, a + '.json'), 'utf8'));
      if (cursor.moved || (cursor.ownLog && cursor.ownLog !== link[a].file)) throw Error(conflict);
    }
    if (fs.existsSync(antigravity + '-journal')) throw Error('Antigravity 正在保存，请稍候。');
    const wal = antigravity + '-wal';
    const key = [stamp(codex), stamp(antigravity), fs.existsSync(wal) ? stamp(wal) : '', stamp(path.join(this.agRoot, 'agyhub_summaries_proto.pb'))].join('|');
    return { codex, antigravity, key };
  }

  // Never open a live App database with SQLite. Recover committed WAL frames
  // only on a private copy, then check all source stamps again before use.
  private readDatabase(file: string) {
    const data = fs.readFileSync(file);
    const wal = file + '-wal';
    if (!fs.existsSync(wal) || !fs.statSync(wal).size) return data;
    const cwd = fs.mkdtempSync(path.join(this.paths.hubDataDir, 'sync-read-'));
    try {
      fs.writeFileSync(path.join(cwd, 'source.db'), data, { mode: 0o600 });
      fs.copyFileSync(wal, path.join(cwd, 'source.db-wal'));
      execFileSync('/usr/bin/sqlite3', ['-batch', '-init', '/dev/null', 'source.db', '.backup merged.db'],
        { cwd, timeout: 4000, stdio: 'ignore' });
      return fs.readFileSync(path.join(cwd, 'merged.db'));
    } finally { fs.rmSync(cwd, { recursive: true, force: true }); }
  }

  private checkDatabase(file: string) {
    ensureOffline(this.agRoot);
    if (['-wal', '-shm', '-journal'].some(ext => fs.existsSync(file + ext))) {
      throw Error('Antigravity 数据库仍有日志，暂停写入。请正常打开并退出 App，勿手动删除日志。');
    }
  }

  private verifyThread(link: Link) {
    const files = walkFiles(this.paths.codexSessionsDir, f => f.endsWith(link.codex.id + '.jsonl') ||
      f.endsWith(link.codex.id + '.jsonl.zst'), 5);
    if (files.length !== 1 || files[0] !== link.codex.file) throw Error('Codex 日志已分卷或移动，请核对原会话。');
    if (fs.existsSync(this.paths.codexStateDbPath)) {
      const result = querySqliteReadOnly<{ rollout_path: string; cwd: string }>(this.paths.codexStateDbPath,
        "SELECT rollout_path,cwd FROM threads WHERE archived=0 AND thread_source='user' AND id='" + link.codex.id + "'");
      if (result.length !== 1 || result[0].rollout_path !== link.codex.file || result[0].cwd !== link.workspace) {
        throw Error('无法在 Codex 索引中确认原会话，请检查归档和工作目录。');
      }
    }
  }

  private read(SQL: SqlJsStatic, link: Link, files: ReturnType<NativeSync['files']>, state?: State) {
    this.verifyThread(link);
    const { project } = readCatalog(this.agRoot, link.workspace, link.antigravity.id);
    const bytes = { codex: fs.readFileSync(files.codex), antigravity: this.readDatabase(files.antigravity) };
    const codex = codexRecords(link, bytes.codex, state?.prefix.codex);
    const antigravity = agRecords(SQL, link, bytes.antigravity, project, state?.prefix.antigravity);
    if (this.files(link).key !== files.key) throw new ChangingFiles();
    return { codex, antigravity, project, bytes };
  }

  async enable(link: Link, stillPaired: () => boolean) {
    const file = this.stateFile(link);
    const SQL = await initSqlJs();
    if (!stillPaired() || fs.existsSync(file) || fs.realpathSync(path.dirname(file)) !== path.dirname(file)) throw Error(conflict);
    const pair = this.read(SQL, link, this.files(link));
    if (!pair.codex.idle || !pair.antigravity.idle) throw Error('请等两边的当前问答结束后再开启同步。');
    const state: State = {
      binding: binding(link),
      base: { codex: pair.codex.turns.length, antigravity: pair.antigravity.turns.length },
      prefix: { codex: pair.codex.checkpoint, antigravity: pair.antigravity.checkpoint },
      context: {}, status: { pending: zeros(), written: zeros() },
    };
    this.stable.delete(link.id);
    writePrivate(file, JSON.stringify(state));
  }

  disable(link: Link) {
    if (!this.status(link)) return;
    const file = this.stateFile(link);
    // Do not replay the mirrored questions as hook notices after switching back.
    for (const target of agents) {
      const source = link[target === 'codex' ? 'antigravity' : 'codex'].file;
      const cursor = path.join(path.dirname(file), target + '.json');
      try {
        const old = JSON.parse(fs.readFileSync(cursor, 'utf8'));
        const next = initialCursor(source, [], fs.statSync(source).size);
        writePrivate(cursor, JSON.stringify({ ...next, moved: old.moved, ownLog: old.ownLog }));
      } catch {
        // Keep synchronization revoked even if an endpoint has been moved.
        writePrivate(cursor, JSON.stringify({ moved: true, error: '请重新配对以恢复钩子。' }));
      }
    }
    fs.unlinkSync(file);
    this.stable.delete(link.id);
  }

  async tick(links: Link[], paired: (link: Link) => boolean) {
    if (this.busy) return;
    this.busy = true;
    try {
      let SQL: SqlJsStatic | undefined;
      for (const link of links) {
        try {
          if (!uuid.test(link.id) || !fs.existsSync(path.join(this.paths.hubDataDir, 'bridge', link.id, 'native-sync.json'))) continue;
          const file = this.stateFile(link);
          SQL ??= await initSqlJs();
          if (!paired(link) || !fs.existsSync(file)) continue;
          this.withLock(file, () => this.pollLink(SQL!, link, file, paired));
        } catch { this.stable.delete(link.id); }
      }
    } finally { this.busy = false; }
  }

  private withLock(file: string, action: () => void) {
    const lock = file + '.lock';
    if (fs.existsSync(lock)) {
      const owner = Number(fs.readFileSync(lock, 'utf8'));
      if (!Number.isSafeInteger(owner) || owner <= 0) return;
      try { process.kill(owner, 0); return; }
      catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ESRCH') return; }
      fs.unlinkSync(lock);
    }
    fs.writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 });
    try { action(); } finally { fs.rmSync(lock, { force: true }); }
  }

  private pollLink(SQL: SqlJsStatic, link: Link, file: string, paired: (link: Link) => boolean) {
    const raw = fs.readFileSync(file, 'utf8');
    const state: State = JSON.parse(raw);
    const current = () => paired(link) && fs.existsSync(file) && fs.readFileSync(file, 'utf8') === raw;
    try {
      if (state.binding !== binding(link)) throw Error(conflict);
      this.sync(SQL, link, state, current);
    } catch (e) {
      this.stable.delete(link.id);
      // The last validated queue is still usable while a new turn is being saved.
      if (e instanceof ChangingFiles) return;
      state.status.error = e instanceof Error && !('code' in e) && /[\u4e00-\u9fff]/.test(e.message)
        ? e.message : '无法确认原生记录或 App 状态，已暂停写入。';
    }
    if (current() && JSON.stringify(state) !== raw) writePrivate(file, JSON.stringify(state));
  }

  private sync(SQL: SqlJsStatic, link: Link, state: State, current: () => boolean) {
    const files = this.files(link);
    const last = this.stable.get(link.id);
    if (last?.key !== files.key) {
      this.stable.set(link.id, { key: files.key, done: false });
      return;
    }
    if (last.done) return;
    if (last.scanned && !state.status.error && agents.every(a =>
        !state.status.pending[a] || state.status.waiting?.[a] === 'turn' || !this.exited(a))) return;
    const pair = this.read(SQL, link, files, state);
    const dir = path.dirname(this.stateFile(link));
    last.scanned = true;
    const queue: Record<ChatAgent, ReturnType<typeof codexRecords>['turns']> = { codex: [], antigravity: [] };
    delete state.status.error;
    const waiting: NonNullable<NativeSyncStatus['waiting']> = {};
    state.status.waiting = waiting;
    for (const source of agents) {
      const target = source === 'codex' ? 'antigravity' : 'codex';
      const from = pair[source], to = pair[target];
      const base = state.base[source];
      if (!Number.isSafeInteger(base) || base < 0 || base > from.turns.length) throw Error(conflict);
      if (from.idle) state.prefix[source] = from.checkpoint;
      const all = from.turns.slice(base).map(t => ({ id: mirrorId(link, source, t.id), lines: t.lines }));
      const pending = all.filter(t => !to.mirrors.has(t.id));
      queue[target] = pending;
      if (pending.length) {
        state.context[target] = pending.slice(-12).map(t => ({ id: t.id, turns: selectTurns(t.lines) }));
      } else delete state.context[target];
      if (pending.length) waiting[target] = to.idle ? 'check' : 'turn';
      state.status.pending[target] = pending.length;
      state.status.written[target] = all.length - pending.length;
    }
    last.done = !agents.some(a => state.status.pending[a]);
    for (const target of agents) {
      if (!state.status.pending[target] || !pair[target].idle) continue;
      if (!this.exited(target)) {
        waiting[target] = 'app';
        continue;
      }
      if (target === 'antigravity') this.checkDatabase(files.antigravity);
      const to = pair[target];
      const pending = queue[target];
      const before = pair.bytes[target];
      const after = appendRecords(SQL, link, target, before, to.checkpoint.count, pending);
      const verified = target === 'codex' ? codexRecords(link, after, to.checkpoint)
        : agRecords(SQL, link, after, pair.project, to.checkpoint);
      if (!verified.idle || pending.some(t => !verified.mirrors.has(t.id))) throw Error('写入前回读校验失败。');
      const guard = () => {
        if (!current()) throw Error(conflict);
        this.verifyThread(link);
        if (target === 'antigravity') this.checkDatabase(files.antigravity);
        if (!before.equals(fs.readFileSync(files[target])) || !current()) throw Error(conflict);
        if (!this.exited(target)) throw Error('目标 App 刚刚启动，已取消本次写入并保留排队记录。');
        if (this.files(link).key !== files.key) throw new ChangingFiles();
      };
      staged(path.join(dir, target + '.before-sync'), before, guard);
      staged(files[target], after, guard);
      state.prefix[target] = verified.checkpoint;
      state.status.written[target] += pending.length;
      state.status.pending[target] = 0;
      delete state.context[target];
      delete waiting[target];
      state.status.lastWrite = new Date().toISOString();
      this.stable.delete(link.id);
      // Re-read both endpoints before the next direction, including after a crash.
      return;
    }
  }
}
