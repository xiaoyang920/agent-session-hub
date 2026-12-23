import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import initSqlJs from 'sql.js';
import type { ChatAgent } from '../src/shared/ir';
import { resolvePlatformPaths } from '../src/core/paths';
import { NativeSync } from '../src/core/native-sync';
import { agRecords, appendRecords, codexRecords } from '../src/core/native-records';
import { codexHistory } from '../src/core/native-codex';
import { antigravityHistory, fields, readCatalog } from '../src/core/native-antigravity';
import { runHook, initialCursor, type Link } from '../src/core/native-hook';
import type { HistoryTurn } from '../src/core/native-history';

const turn = (q: string): HistoryTurn => [{ role: 'user', text: q }, { role: 'assistant', text: q + ' 完成' }];
const yes = () => true;
async function fixture(t: TestContext) {
  const SQL = await initSqlJs();
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hub-sync-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const paths = resolvePlatformPaths(home);
  const cid = randomUUID(), aid = randomUUID(), project = randomUUID();
  const cx = path.join(paths.codexSessionsDir, 'rollout-' + cid + '.jsonl');
  const log = path.join(paths.antigravityBrainDir, aid, '.system_generated/logs/transcript.jsonl');
  const link: Link = { id: randomUUID(), thread: 'test', workspace: home,
    codex: { id: cid, file: cx, title: 'cx' }, antigravity: { id: aid, file: log, title: 'ag' } };
  const root = path.dirname(paths.antigravityBrainDir);
  const ag = path.join(root, 'conversations', aid + '.db');
  const dir = path.join(paths.hubDataDir, 'bridge', link.id);
  for (const folder of [dir, path.dirname(log), path.dirname(cx), path.dirname(ag), path.join(root, 'daemon')])
    fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(log, '');
  fs.writeFileSync(path.join(dir, '../links.json'), JSON.stringify([link]));
  fs.writeFileSync(cx, codexHistory(cid, home, [turn('cx-old')], Date.now()));
  const seed = randomUUID();
  const catalog = path.join(root, 'agyhub_summaries_proto.pb');
  fs.writeFileSync(catalog, fields([1, fields([1, seed], [2, fields([17,
    fields([6, seed], [7, pathToFileURL(home).href], [18, project])])])]));
  const built = await antigravityHistory(aid, readCatalog(root, home), [turn('ag-old')], Date.now());
  fs.writeFileSync(ag, built.bytes);
  fs.writeFileSync(catalog, built.after);
  for (const [target, source] of [['codex', log], ['antigravity', cx]]) {
    fs.writeFileSync(path.join(dir, target + '.json'), JSON.stringify(initialCursor(source, [], fs.statSync(source).size)));
  }
  const records = (a: ChatAgent) => a === 'codex' ? codexRecords(link, fs.readFileSync(cx)) :
    agRecords(SQL, link, fs.readFileSync(ag), project);
  function add(a: ChatAgent, q: string) {
    const file = a === 'codex' ? cx : ag;
    fs.writeFileSync(file, appendRecords(SQL, link, a, fs.readFileSync(file), records(a).checkpoint.count,
      [{ id: randomUUID(), lines: turn(q) }]));
  }
  const closed = { codex: false, antigravity: false };
  const service = () => new NativeSync(paths, a => closed[a]);
  const sync = service();
  async function poll(s = sync, n = 2) { for (let i = 0; i < n; i++) await s.tick([link], yes); }
  const hook = (a: ChatAgent) => JSON.parse(JSON.stringify(runHook(path.dirname(dir), a === 'codex' ?
    { hook_event_name: 'UserPromptSubmit', session_id: cid, cwd: home, transcript_path: cx } :
    { hookEventName: 'PreInvocation', conversationId: aid, workspacePaths: [home], transcriptPath: log, invocationNum: 0 })));
  return { paths, dir, link, closed, service, sync, add, records, poll, hook, ag, cx, root };
}

test('双向补写原会话，运行时只传静默上下文，保留两端新增内容，重启和崩溃恢复不回传', async t => {
  const { dir, link, closed, service, sync, add, records, poll, hook, ag, cx } = await fixture(t);
  await poll();
  assert.equal(sync.status(link), undefined);
  await sync.enable(link, yes);
  add('codex', 'cx-new token=private');
  add('antigravity', 'ag-new');
  const beforeCX = fs.readFileSync(cx), beforeAG = fs.readFileSync(ag);
  await poll();
  assert.deepEqual(sync.status(link)?.pending, { codex: 1, antigravity: 1 });
  assert.deepEqual(sync.status(link)?.waiting, { codex: 'app', antigravity: 'app' });
  assert.deepEqual(fs.readFileSync(cx), beforeCX);
  assert.deepEqual(fs.readFileSync(ag), beforeAG);
  const output = hook('antigravity');
  assert.equal(output.injectSteps.length, 1);
  assert.match(output.injectSteps[0].systemMessage.systemMessage, /cx-new/);
  assert.doesNotMatch(JSON.stringify(output), /cx-old|private|userMessage/);
  assert.deepEqual(hook('antigravity'), {});
  const reverse = hook('codex');
  assert.equal(reverse.systemMessage, undefined);
  assert.match(reverse.hookSpecificOutput.additionalContext, /ag-new/);
  const file = path.join(dir,'native-sync.json');
  const state = fs.readFileSync(file);
  closed.codex = true;
  await poll();
  assert.deepEqual(fs.readFileSync(path.join(dir, 'codex.before-sync')), beforeCX);
  assert.deepEqual(fs.readFileSync(cx).subarray(0, beforeCX.length), beforeCX);
  assert.match(fs.readFileSync(cx, 'utf8'), /【来自 Antigravity】\\nag-new 完成/);
  const updated = fs.readFileSync(cx);
  fs.writeFileSync(file, state); // simulate crash between publication and cursor update
  closed.antigravity = true;
  await poll(service(), 6);
  assert.equal(sync.status(link)?.error, undefined);
  assert.deepEqual(fs.readFileSync(cx), updated);
  assert.deepEqual(fs.readFileSync(path.join(dir, 'antigravity.before-sync')), beforeAG);
  assert.equal(records('codex').mirrors.size, 1);
  assert.equal(records('antigravity').mirrors.size, 1);
  assert.deepEqual(sync.status(link)?.written, { codex: 1, antigravity: 1 });
  assert.deepEqual(hook('antigravity'), {});
  add('codex', 'cx-new token=private');
  await poll(service(), 4);
  assert.equal(records('antigravity').mirrors.size, 2);
  assert.equal(records('codex').mirrors.size, 1);
  sync.disable(link);
  assert.deepEqual(hook('antigravity'), {});
  add('codex', 'stop');
  await poll();
  assert.equal(records('antigravity').mirrors.size, 2);
});

test('未完成问答、日志回退和中途重启均不覆盖文件', async t => {
  const { sync, link, add, cx, ag, poll, closed, paths } = await fixture(t);
  await sync.enable(link, yes);
  add('codex', 'cx-new');
  const before = fs.readFileSync(ag);
  const full = fs.readFileSync(cx, 'utf8');
  fs.writeFileSync(cx, full.trimEnd().split('\n').slice(0,-1).join('\n') + '\n');
  closed.antigravity = true;
  await poll();
  assert.deepEqual(fs.readFileSync(ag), before);
  fs.writeFileSync(cx, full);
  let checks = 0;
  const restarting = new NativeSync(paths, () => ++checks < 3);
  await poll(restarting);
  assert.deepEqual(fs.readFileSync(ag), before);
  assert.ok(restarting.status(link)?.error);
  fs.writeFileSync(cx, full.replace('cx-old','edited'));
  await poll();
  assert.match(sync.status(link)?.error ?? '', /回退/);
  assert.deepEqual(fs.readFileSync(ag), before);
});

test('数据库旁有日志、守护进程仍在或配对撤销时不写入', async t => {
  const { sync, link, add, closed, poll, ag, root } = await fixture(t);
  await sync.enable(link, yes);
  add('codex', 'cx-next');
  closed.antigravity = true;
  const before = fs.readFileSync(ag);
  for (const file of [ag + '-wal', path.join(root, 'daemon/hub_1.json')]) {
    fs.writeFileSync(file,'');
    await poll();
    assert.ok(sync.status(link)?.error);
    fs.unlinkSync(file);
    assert.deepEqual(fs.readFileSync(ag), before);
  }
  await sync.tick([link], () => false);
  await sync.tick([link], () => false);
  assert.deepEqual(fs.readFileSync(ag), before);
});

test('待写入期间只静默传入本次新增内容，分卷时停止', async t => {
  const { sync, poll, link, cx, hook, add, closed, ag } = await fixture(t);
  await sync.enable(link, yes);
  add('codex', 'FIRST');
  await poll();
  assert.match(JSON.stringify(hook('antigravity')), /FIRST/);
  add('codex', 'SECOND');
  await poll();
  const next = JSON.stringify(hook('antigravity'));
  assert.match(next, /SECOND/);
  assert.doesNotMatch(next, /FIRST/);
  const before = fs.readFileSync(ag);
  fs.copyFileSync(cx, cx.replace('rollout-', 'rollout-next-'));
  closed.antigravity = true;
  await poll();
  assert.match(sync.status(link)?.error ?? '', /分卷/);
  assert.deepEqual(fs.readFileSync(ag), before);
});

test('从活动 Antigravity 的 WAL 副本读取已提交记录，不修改其数据库和日志', {
  skip: process.platform !== 'darwin',
}, async t => {
  const { sync, poll, link, add, ag, closed, cx } = await fixture(t);
  await sync.enable(link, yes);
  const old = fs.readFileSync(ag);
  add('antigravity','WAL-NEW');
  fs.renameSync(ag, ag + '.updated');
  fs.writeFileSync(ag, old);
  const { spawn } = await import('node:child_process');
  const sqlite = spawn('/usr/bin/sqlite3', ['-init','/dev/null',path.basename(ag)], { cwd: path.dirname(ag) });
  t.after(() => { sqlite.stdin.end(); });
  sqlite.stdin.write("PRAGMA journal_mode=WAL; ATTACH '" + path.basename(ag) + ".updated' AS newer; " +
    "INSERT INTO main.steps SELECT * FROM newer.steps WHERE idx >= 2;\n.print done\n");
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('WAL setup timeout')), 3000);
    sqlite.stdout.on('data', b => { if (b.toString().includes('done')) { clearTimeout(timer); resolve(); } });
    sqlite.stderr.on('data', b => reject(Error(b.toString())));
  });
  const before = fs.readFileSync(ag), wal = fs.readFileSync(ag + '-wal');
  assert.ok(wal.length);
  closed.codex = true;
  await poll();
  assert.equal(sync.status(link)?.error, undefined);
  assert.match(fs.readFileSync(cx, 'utf8'), /WAL-NEW/);
  assert.deepEqual(fs.readFileSync(ag), before);
  assert.deepEqual(fs.readFileSync(ag + '-wal'), wal);
  sqlite.stdin.end();
  await new Promise(resolve => sqlite.on('exit', resolve));
});

test('复核期间来源继续保存，暂缓写入并保留已核对内容，稳定后自行追平', async t => {
  const { sync, poll, link, cx, add, records, paths, hook, dir } = await fixture(t);
  await sync.enable(link, yes);
  add('codex', 'FIRST');
  await poll();
  const result = hook('antigravity');
  const cursor = JSON.parse(fs.readFileSync(path.join(dir, 'antigravity.json'), 'utf8'));
  assert.equal(cursor.count, 2);
  assert.ok(cursor.injected && cursor.batch && JSON.stringify(result).includes(cursor.batch));
  let changing = true;
  const duringSave = new NativeSync(paths, agent => {
    if (changing && agent === 'antigravity') {
      changing = false;
      add('codex', 'SECOND');
    }
    return true;
  });
  await poll(duringSave);
  assert.equal(duringSave.status(link)?.error, undefined);
  assert.ok(duringSave.status(link)?.checking);
  assert.equal(duringSave.status(link)?.pending.antigravity, 1);
  assert.deepEqual(hook('antigravity'), {});
  assert.equal(records('antigravity').mirrors.size, 0);
  await poll(duringSave, 4);
  assert.equal(duringSave.status(link)?.pending.antigravity, 0);
  assert.equal(duringSave.status(link)?.written.antigravity, 2);
  assert.equal(records('antigravity').mirrors.size, 2);
  assert.equal(records('codex').turns.length, 3);
  assert.ok(fs.existsSync(cx));
});

test('接收端还有未完成的回答时不补写，状态说明等待原因', async t => {
  const { sync, poll, link, cx, add, closed } = await fixture(t);
  await sync.enable(link, yes);
  add('antigravity', 'NEW');
  add('codex', 'unfinished');
  const full = fs.readFileSync(cx, 'utf8');
  fs.writeFileSync(cx, full.trimEnd().split('\n').slice(0,-1).join('\n') + '\n');
  closed.codex = true;
  await poll();
  assert.equal(sync.status(link)?.waiting?.codex, 'turn');
  assert.equal(sync.status(link)?.pending.codex, 1);
  assert.equal(sync.status(link)?.written.codex, 0);
  fs.writeFileSync(cx, full);
  await poll();
  assert.equal(sync.status(link)?.written.codex, 1);
});
