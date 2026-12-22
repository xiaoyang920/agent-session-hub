import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import type { SqlJsStatic } from 'sql.js';
import type { CanonicalMessage, ChatAgent } from '../shared/ir';
import type { Link } from './native-hook';
import { nativeHistory, type HistoryTurn } from './native-history';
import { isMirrorTurn, extractCodexContent, unwrapAntigravityUserText } from './message-text';
import { numberField, part, insertSteps } from './native-antigravity';
import { codexHistory } from './native-codex';

export type RecordTurn = { id: string; lines: HistoryTurn };
export type Checkpoint = { count: number; hash: string };
const changed = '原会话已回退或修改，已停止写入。请核对历史后重新开启。';
const invalid = '原生会话格式、编号或项目不匹配，未写入。';
const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;

export function mirrorId(link: Link, agent: ChatAgent, id: string) {
  const h = createHash('sha256').update(JSON.stringify([link.id, agent, link[agent].id, id])).digest('hex');
  return '48554231-' + h.slice(0, 4) + '-4' + h.slice(4, 7) + '-8' + h.slice(7, 10) + '-' + h.slice(10, 22);
}

// Track the physical prefix as well as the visible turns. An edit to a previous
// step (including a mirror) must never be mistaken for a new reply.
function stream(agent: ChatAgent, previous?: Checkpoint) {
  const hash = createHash('sha256');
  let count = 0;
  const turns: RecordTurn[] = [];
  const mirrors = new Set<string>();
  const seen = new Set<string>();
  function row(data: string | Buffer) {
    hash.update(String(data.length) + '/').update(data);
    count++;
    if (previous?.count === count && previous.hash !== hash.copy().digest('hex')) throw Error(changed);
  }
  function complete(id: string, messages: CanonicalMessage[]) {
    const compact = agent === 'antigravity' && /^[a-f0-9]{32}$/i.test(id);
    if ((!uuid.test(id) && !compact) || seen.has(id)) throw Error(invalid);
    seen.add(id);
    if (isMirrorTurn(id)) { mirrors.add(id); return; }
    const { turns: clean } = nativeHistory([{ agent, messages }]);
    if (clean.length === 1) turns.push({ id, lines: clean[0] });
  }
  function finish(idle: boolean) {
    if (!count || (previous && (previous.count < 1 || previous.count > count))) throw Error(changed);
    return { checkpoint: { count, hash: hash.digest('hex') }, idle, turns, mirrors };
  }
  return { row, complete, finish };
}

export function codexRecords(link: Link, bytes: Buffer, previous?: Checkpoint) {
  const src = stream('codex', previous);
  if (bytes.at(-1) !== 10) throw Error('Codex 正在保存，等待记录完整。');
  let active = '';
  let users: CanonicalMessage[] = [];
  const lines = new TextDecoder('utf-8', { fatal: true }).decode(bytes).split('\n');
  lines.pop();
  for (const [index, line] of lines.entries()) {
    const { ordinal, timestamp, type, payload: p } = JSON.parse(line);
    if (ordinal !== index || !p) throw Error(invalid);
    if (!index && (type !== 'session_meta' || p.id !== link.codex.id || p.history_mode !== 'paginated' ||
        p.cwd !== link.workspace || p.thread_source !== 'user')) throw Error(invalid);
    if ((type === 'turn_context' && p.cwd && p.cwd !== link.workspace) ||
        (type === 'session_meta' && (index || p.parent_thread_id || p.source?.subagent))) throw Error(invalid);
    src.row(line);
    if (type !== 'event_msg') continue;
    if (p.type === 'thread_rolled_back') throw Error(changed);
    if (p.type === 'task_started') {
      if (!uuid.test(p.turn_id)) throw Error(invalid);
      active = p.turn_id;
      users = [];
    } else if (active && active === p.turn_id) {
      if (p.type === 'item_completed' && p.item?.type === 'UserMessage') {
        const { text } = extractCodexContent(p.item.content, true);
        users.push({ id: p.item.id, role: 'user', text, timestamp });
      } else if (p.type === 'turn_aborted') active = '';
      else if (p.type === 'task_complete') {
        if (typeof p.last_agent_message === 'string') {
          src.complete(active, [...users, { id: active, role: 'assistant', text: p.last_agent_message, timestamp }]);
        }
        active = '';
      }
    }
  }
  return src.finish(!active);
}

function asBuffer(value: unknown) {
  if (!(value instanceof Uint8Array)) throw Error(invalid);
  return Buffer.from(value);
}

export function agRecords(SQL: SqlJsStatic, link: Link, bytes: Buffer, project: string, previous?: Checkpoint) {
  const db = new SQL.Database(Uint8Array.from(bytes));
  try {
    const scalar = (query: string) => db.exec(query)[0]?.values[0][0];
    if (scalar('PRAGMA user_version') !== 1 || scalar('PRAGMA integrity_check') !== 'ok' ||
        scalar('SELECT count(*) FROM trajectory_meta') !== 1 ||
        scalar('SELECT cascade_id FROM trajectory_meta') !== link.antigravity.id ||
        scalar("SELECT count(*) FROM sqlite_master WHERE type='trigger'") !== 0) throw Error(invalid);
    const meta = asBuffer(scalar("SELECT data FROM trajectory_metadata_blob WHERE id='main'"));
    if (part(meta, 7).toString() !== pathToFileURL(link.workspace).href ||
        part(meta, 6).toString() !== link.antigravity.id || part(meta, 18).toString() !== project) throw Error(invalid);
    const src = stream('antigravity', previous);
    const rows = db.exec('SELECT idx,step_type,status,step_format,metadata,step_payload FROM steps ORDER BY idx')[0]?.values ?? [];
    let user: CanonicalMessage | undefined;
    let idle = false;
    for (const [index, [idx, type, status, format, raw, payload]] of rows.entries()) {
      if (idx !== index || format !== 0) throw Error(invalid);
      const data = asBuffer(raw), body = asBuffer(payload);
      src.row(createHash('sha256').update(JSON.stringify([idx, type, status, data.length])).update(data).update(body).digest());
      idle = false;
      if (type !== 14 && type !== 15) continue;
      const id = part(data, 12).toString();
      const origin = numberField(data, 3);
      const ts = part(data, 1);
      const time = (numberField(ts, 1) ?? 0) * 1000 + Math.floor((numberField(ts, 2) ?? 0) / 1e6);
      const timestamp = time ? new Date(time).toISOString() : undefined;
      if (type === 14 && origin === 4) {
        const text = unwrapAntigravityUserText(part(part(body, 19), 2).toString());
        user = status === 3 && text ? { id, text, role: 'user', timestamp } : undefined;
      } else if (type === 15 && origin === 2 && status === 3) {
        const answer = part(body, 20);
        const text = part(answer, 1).toString() || part(answer, 8).toString();
        if (part(answer, 7).length || !text || user?.id !== id) continue;
        src.complete(id, [user, { id, text, role: 'assistant', timestamp }]);
        user = undefined;
        idle = true;
      }
    }
    return src.finish(idle);
  } finally { db.close(); }
}

export function appendRecords(SQL: SqlJsStatic, link: Link, target: ChatAgent, bytes: Buffer,
    start: number, additions: RecordTurn[]) {
  const ids = additions.map(t => t.id);
  const turns = additions.map(t => t.lines);
  if (target === 'codex') {
    return Buffer.concat([bytes, codexHistory(link.codex.id, link.workspace, turns, Date.now(), { ordinal: start, ids })]);
  }
  // sql.js may modify the supplied storage. Keep the original for comparison and backup.
  const db = new SQL.Database(Uint8Array.from(bytes));
  try {
    db.run('BEGIN');
    insertSteps(db, turns, Date.now(), start, ids);
    db.run('COMMIT');
    return Buffer.from(db.export());
  } finally { db.close(); }
}
