import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import initSqlJs from 'sql.js';
import type { HistoryTurn } from './native-history';

// Antigravity 2.42.0 desktop profile. Decode only the fields needed for
// project selection. Preserve the entire original catalog byte-for-byte.
function varint(value: number) {
  const bytes = [];
  while (value >= 128) {
    bytes.push((value % 128) + 128);
    value = Math.floor(value / 128);
  }
  return Buffer.from([...bytes, value]);
}

export function fields(...items: [number, string | number | Buffer][]) {
  const out: Buffer[] = [];
  for (const [n, v] of items) {
    if (typeof v === 'number') out.push(varint(n * 8), varint(v));
    else {
      const b = typeof v === 'string' ? Buffer.from(v) : v;
      out.push(varint(n * 8 + 2), varint(b.length), b);
    }
  }
  return Buffer.concat(out);
}

const incompatible = 'Antigravity 会话索引格式不兼容，未写入。';
function* blobs(bytes: Buffer) {
  let pos = 0;
  function take() {
    let n = 0;
    for (let i = 0; i < 10 && pos < bytes.length; i++) {
      const byte = bytes[pos++];
      n += (byte & 127) * 2 ** (7 * i);
      if (byte < 128) return n;
    }
    throw Error(incompatible);
  }
  while (pos < bytes.length) {
    const key = take();
    if (key < 8 || key > 0xffffffff) throw Error(incompatible);
    const wire = key % 8;
    if (wire === 0) { yield { number: Math.floor(key / 8), value: take(), data: Buffer.alloc(0) }; continue; }
    const size = wire === 2 ? take() : wire === 1 ? 8 : wire === 5 ? 4 : -1;
    if (size < 0 || size > bytes.length - pos) throw Error(incompatible);
    if (wire === 2) yield { number: Math.floor(key / 8), data: bytes.subarray(pos, pos + size) };
    pos += size;
  }
}
export function numberField(bytes: Buffer, number: number) {
  for (const b of blobs(bytes)) if (b.number === number) return b.value;
}
export function part(bytes: Buffer, number: number) {
  for (const b of blobs(bytes)) if (b.number === number) return b.data;
  return Buffer.alloc(0);
}
const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
export function catalogEntries(bytes: Buffer) {
  const map = new Map<string, Buffer>();
  for (const { number, data } of blobs(bytes)) {
    if (number !== 1) continue;
    const id = part(data, 1).toString();
    const raw = part(data, 2);
    if (!uuid.test(id) || !raw.length || map.has(id)) throw Error(incompatible);
    map.set(id, raw);
  }
  if (!map.size) throw Error(incompatible);
  return map;
}

export function readCatalog(root: string, workspace: string, preferred?: string) {
  const file = path.join(root, 'agyhub_summaries_proto.pb');
  if (!fs.existsSync(file) || !fs.lstatSync(file).isFile()) throw Error('未找到 Antigravity 本地索引，请先在该 App 中打开项目并创建会话。');
  const before = fs.readFileSync(file);
  const entries = catalogEntries(before);
  const uri = pathToFileURL(workspace).href;
  const projects = new Set<string>();
  for (const [id, summary] of entries) {
    if (preferred && preferred !== id) continue;
    const meta = part(summary, 17);
    const project = part(meta, 18).toString();
    if (part(meta, 7).toString() === uri && uuid.test(project) && part(meta, 6).toString() === id) projects.add(project);
  }
  if (projects.size !== 1) throw Error('无法唯一匹配 Antigravity 项目，请选中该目录的 Antigravity 原会话。');
  return { file, before, entries, uri, project: [...projects][0] };
}

export function ensureOffline(root: string) {
  const daemon = path.join(root, 'daemon');
  if (!fs.existsSync(daemon) || fs.readdirSync(daemon).some(f => /^hub_.*\.json$/.test(f))) {
    throw Error('请先保存工作并完全退出 Antigravity（⌘Q），再刷新预览。');
  }
}

function stamp(ms: number) {
  return fields([1, Math.floor(ms / 1000)], [2, (ms % 1000) * 1000000]);
}

const schema = `
  PRAGMA page_size=32768;
  PRAGMA user_version=1;
  CREATE TABLE trajectory_meta(trajectory_id TEXT PRIMARY KEY,cascade_id TEXT,trajectory_type INTEGER,source INTEGER);
  CREATE TABLE steps(idx INTEGER PRIMARY KEY,step_type INTEGER NOT NULL DEFAULT 0,status INTEGER NOT NULL DEFAULT 0,
    has_subtrajectory NUMERIC NOT NULL DEFAULT false,metadata BLOB,error_details BLOB,permissions BLOB,
    task_details BLOB,render_info BLOB,step_payload BLOB,step_format INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY,data BLOB,size INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE executor_metadata(idx INTEGER PRIMARY KEY,data BLOB);
  CREATE TABLE parent_references(idx INTEGER PRIMARY KEY,data BLOB);
  CREATE TABLE trajectory_metadata_blob(id TEXT DEFAULT "main" PRIMARY KEY,data BLOB);
  CREATE TABLE battle_mode_infos(idx INTEGER PRIMARY KEY,data BLOB);
  CREATE INDEX idx_steps_status ON steps(status);
  CREATE INDEX idx_steps_step_type ON steps(step_type);`;

export async function antigravityHistory(id: string, catalog: ReturnType<typeof readCatalog>, turns: HistoryTurn[], now: number) {
  const { project, uri } = catalog;
  const trajectory = randomUUID();
  const ts = stamp(now);
  const folder = fields([1, uri], [3, '']);
  const meta = fields([1, folder], [2, ts], [3, randomUUID()], [6, id], [7, uri], [18, project], [25, 1]);
  const title = '统一记录 · ' + turns[0][0].text.replace(/\s+/g, ' ').slice(0, 55);
  const SQL = await initSqlJs();
  const db = new SQL.Database();
  try {
    db.exec(schema);
    db.run('INSERT INTO trajectory_meta VALUES (?,?,4,1)', [trajectory, id]);
    db.run("INSERT INTO trajectory_metadata_blob VALUES ('main',?)", [meta]);
    const { count, lastUser } = insertSteps(db, turns, now);
    if (db.exec('PRAGMA integrity_check')[0].values[0][0] !== 'ok' ||
        db.exec('SELECT count(*) FROM steps')[0].values[0][0] !== count) throw Error('副本校验失败。');
    const summary = fields([1, title], [2, count], [3, ts], [4, trajectory], [5, 1], [7, ts], [9, folder],
      [10, ts], [15, fields([1, title], [7, ts])], [16, lastUser], [17, meta], [22, 4], [28, 4]);
    const after = Buffer.concat([catalog.before, fields([1, fields([1, id], [2, summary])])]);
    const checked = catalogEntries(after);
    if (checked.size !== catalog.entries.size + 1 || !checked.get(id)?.equals(summary)) throw Error(incompatible);
    return { after, bytes: Buffer.from(db.export()) };
  } finally { db.close(); }
}

export function insertSteps(db: import('sql.js').Database, turns: HistoryTurn[], now: number, start = 0, ids?: string[]) {
  const insert = db.prepare('INSERT INTO steps(idx,step_type,status,metadata,step_payload) VALUES (?,?,3,?,?)');
  let count = start, lastUser = 0;
  try {
    for (const [index, turn] of turns.entries()) {
      const turnId = ids?.[index] ?? randomUUID();
      for (const line of turn) {
        const user = line.role === 'user';
        if (user) lastUser = count;
        const type = user ? 14 : 15;
        const data = fields([1, stamp(line.time ?? now)], [3, user ? 4 : 2], [12, turnId], [35, randomUUID().replaceAll('-', '')]);
        const body = user ? fields([2, line.text], [3, fields([1, line.text])]) :
          fields([1, line.text], [8, line.text], [12, 2]);
        const payload = fields([1, type], [4, 3], [5, data], [user ? 19 : 20, body]);
        insert.run([count++, type, data, payload]);
      }
    }
  } finally { insert.free(); }
  return { count, lastUser };
}
