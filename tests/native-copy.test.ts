import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import initSqlJs from 'sql.js';
import { SessionHubRegistry } from '../src/core/registry';
import { nativeHistory } from '../src/core/native-history';
import { fields, catalogEntries } from '../src/core/native-antigravity';
import { NativeCopies } from '../src/core/native-copy';
import type { CanonicalSession } from '../src/shared/ir';
import type { NativeCopyRequest } from '../src/shared/types';

function fixture(t: TestContext) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'Hub native ')));
  t.after(() => fs.rmSync(home, { force: true, recursive: true }));
  const reg = new SessionHubRegistry(home);
  const root = path.dirname(reg.paths.antigravityBrainDir);
  const aid = randomUUID(), project = randomUUID();
  const catalog = path.join(root, 'agyhub_summaries_proto.pb');
  const cx = path.join(reg.paths.codexSessionsDir, 'cx.jsonl');
  for (const dir of ['conversations', 'daemon']) fs.mkdirSync(path.join(root, dir), { recursive: true });
  fs.mkdirSync(path.dirname(cx), { recursive: true });
  const before = fields([1, fields([1, aid], [2, fields([17, fields([6, aid], [7, pathToFileURL(home).href], [18, project])])])], [2, 'keep']);
  fs.writeFileSync(catalog, before);
  const row = (v: object) => JSON.stringify(v) + '\n';
  const line = (role: string, text: string, sec = 0) => row({ timestamp: new Date(1700000000000 + sec * 1000).toISOString(),
    type: 'response_item', payload: { type: 'message', role, content: [{ type: 'input_text', text }] } });
  fs.writeFileSync(cx, row({ type: 'session_meta', payload: { id: 'cx', cwd: home } }) +
    line('user', '问题一') + line('assistant', '答复 token=private', 8));
  reg.refreshIndex();
  const req: NativeCopyRequest = { target: 'codex', uids: ['codex:cx'] };
  return { home, root, reg, req, service: new NativeCopies(reg), cx, line, catalog, before };
}

test('交叉问答不串线，保留重复提问，排除通知、工具、进度和未完成轮次', () => {
  const msg = (role: string, text: string, n: number) => ({ role, text, timestamp: new Date(1700000000000 + n * 1000).toISOString() });
  const sessions = [
    { agent: 'codex', messages: [msg('user','继续',1), msg('tool','tool',2), msg('system','sys',3),
      { ...msg('assistant','progress',4), phase:'commentary' }, msg('assistant','一',6), msg('user','继续',9)] },
    { agent: 'antigravity', messages: [msg('user','【Session Hub · 来自 Codex】',1),
      msg('user','继续',2), msg('assistant','二',3), msg('user','继续',4), msg('assistant','三',5)] },
  ] as CanonicalSession[];
  const plan = nativeHistory(sessions);
  assert.deepEqual(plan.turns.flat().map(l => l.text), ['继续','【来自 Codex】\n一','继续','【来自 Antigravity】\n二','继续','【来自 Antigravity】\n三']);
  assert.equal(plan.omitted, 3);
});

test('Codex 原生记录读回、重启幂等、预览失效和新增轮次分版', async t => {
  const { reg, req, service, cx, home, line } = fixture(t);
  const original = fs.readFileSync(cx);
  const v1 = service.preview(req);
  const id = await service.create(req, v1.version);
  const session = reg.getSession('codex:' + id)!;
  assert.deepEqual(session.messages.map(m => m.text), ['问题一','【来自 Codex】\n答复 token=[已隐藏]']);
  const bytes = fs.readFileSync(session.sourceFilePath);
  const rows = bytes.toString().trim().split('\n').map(l => JSON.parse(l));
  assert.deepEqual(rows.map(r => r.ordinal), [0,1,2,3,4,5,6]);
  assert.deepEqual(rows.filter(r => r.payload.item).map(r => r.payload.item.type), ['UserMessage','AgentMessage']);
  assert.equal(await new NativeCopies(new SessionHubRegistry(home)).create(req, v1.version), id);
  assert.deepEqual(fs.readFileSync(cx), original);
  fs.appendFileSync(cx, line('user','问题二',10) + line('assistant','回答二',11));
  await assert.rejects(service.create(req, v1.version), /消息已变化/);
  const v2 = service.preview(req);
  assert.equal(v2.added, 1);
  const next = await service.create(req, v2.version);
  assert.notEqual(next, id);
  assert.equal(reg.getSession('codex:' + next)!.messages.length, 4);
  assert.deepEqual(bytes, fs.readFileSync(session.sourceFilePath));
});

test('Antigravity 运行时拒写，退出后新增独立会话并备份，已存在时不覆盖', async t => {
  const { req, service, root, catalog, before, reg } = fixture(t);
  req.target = 'antigravity';
  const daemon = path.join(root,'daemon/hub_456.json');
  fs.writeFileSync(daemon,'{}');
  const v = service.preview(req);
  assert.match(v.blocked!, /完全退出/);
  await assert.rejects(service.create(req, v.version), /完全退出/);
  assert.deepEqual(fs.readFileSync(catalog), before);
  fs.unlinkSync(daemon);
  const id = await service.create(req, v.version);
  const after = fs.readFileSync(catalog);
  assert.ok(catalogEntries(after).has(id));
  assert.ok(after.subarray(0, before.length).equals(before));
  assert.deepEqual(fs.readFileSync(path.join(reg.paths.hubDataDir, 'native-copies', id + '.before.pb')), before);
  const SQL = await initSqlJs();
  const db = new SQL.Database(fs.readFileSync(path.join(root, 'conversations', id + '.db')));
  try {
    assert.equal(db.exec('PRAGMA user_version')[0].values[0][0], 1);
    assert.equal(db.exec('PRAGMA page_size')[0].values[0][0], 32768);
    const rows = db.exec('SELECT step_type,step_payload FROM steps ORDER BY idx')[0].values;
    assert.deepEqual(rows.map(r => r[0]), [14,15]);
    assert.ok(Buffer.from(rows[1][1] as Uint8Array).includes('【来自 Codex】\n答复 token=[已隐藏]'));
  } finally { db.close(); }
  assert.equal(await service.create(req, v.version), id);
  assert.deepEqual(fs.readFileSync(catalog), after);
});

test('索引不兼容、预览后数据变化和目录不匹配均停止写入', async t => {
  const { req, service, root, catalog, before } = fixture(t);
  req.target = 'antigravity';
  const v = service.preview(req);
  const changed = Buffer.concat([before, fields([2, 'changed'])]);
  const creating = service.create(req, v.version);
  fs.writeFileSync(catalog, changed);
  await assert.rejects(creating, /索引已变化/);
  assert.deepEqual(fs.readdirSync(path.join(root,'conversations')), []);
  assert.deepEqual(fs.readFileSync(catalog), changed);
  fs.writeFileSync(catalog, Buffer.from([10, 70]));
  assert.throws(() => service.preview(req), /不兼容/);
  fs.writeFileSync(catalog, fields([1,fields([1,randomUUID()],[2,''])]));
  assert.throws(() => service.preview(req), /不兼容/);
  assert.throws(() => service.preview({ ...req, uids:['codex:../x'] }), /不在项目/);
});

test('合并已有副本与原会话只保留一份有相同时间戳的问答，后续两条分支都保留', async t => {
  const { reg, req, service, cx, line } = fixture(t);
  const id = await service.create(req, service.preview(req).version);
  const imported = reg.getSession('codex:' + id)!;
  fs.appendFileSync(imported.sourceFilePath, line('user', '继续', 20) + line('assistant', '分支二', 21));
  fs.appendFileSync(cx, line('user', '继续', 15) + line('assistant','分支一',16));
  reg.refreshIndex();
  const pair = { ...req, uids: [imported.uid, 'codex:cx'] };
  const v = service.preview(pair);
  assert.equal(v.overlap, 1);
  assert.equal(v.turns, 3);
  assert.equal(service.preview({ ...pair, uids: [...pair.uids].reverse() }).version, v.version);
  const merged = await service.create(pair, v.version);
  assert.deepEqual(reg.getSession('codex:' + merged)!.messages.map(m => m.text),
    ['问题一','【来自 Codex】\n答复 token=[已隐藏]','继续','【来自 Codex】\n分支一','继续','【来自 Codex】\n分支二']);
});

test('不同目录不能合并，预览一条未结束的记录也不会写文件', t => {
  const { home, reg, req, service, line } = fixture(t);
  const sub = path.join(home, 'sub');
  fs.mkdirSync(sub);
  fs.writeFileSync(path.join(reg.paths.codexSessionsDir, 'sub.jsonl'),
    JSON.stringify({ type: 'session_meta', payload: { id: 'sub', cwd: sub } }) + '\n' + line('user','还没有回答'));
  reg.refreshIndex();
  assert.throws(() => service.preview({ ...req, uids: ['codex:sub'] }), /完整文字问答/);
  assert.throws(() => service.preview({ ...req, uids: ['codex:cx','codex:sub'] }), /同一项目/);
  assert.equal(fs.existsSync(path.join(reg.paths.hubDataDir,'native-copies')), false);
});
