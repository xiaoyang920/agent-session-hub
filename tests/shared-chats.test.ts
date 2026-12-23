import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { SessionHubRegistry } from '../src/core/registry';
import { chatArgs, ChatStream, runChatProcess, type ChatRun, type ChatRunner } from '../src/core/chat-runner';
import { SharedChats } from '../src/core/shared-chats';

function temp(t: TestContext) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ash-chat-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}

const reply = (text: string, nativeId?: string) => ({ text, nativeId, tools: [], files: [] });
const tick = () => new Promise(resolve => setImmediate(resolve));
async function done(chats: SharedChats, uid: string) {
  for (let i = 0; i < 100; i++) {
    const snapshot = chats.sync(uid, 0);
    if (!snapshot.running) return snapshot;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('Timed out waiting for mock CLI');
}

function seed(registry: SessionHubRegistry, workspace: string) {
  const dir = registry.paths.codexSessionsDir;
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'rollout-original.jsonl');
  const message = (id: string, text: string) => JSON.stringify({ type: 'response_item', payload: { type: 'message', id, role: 'user', content: [{ text }] } }) + '\n';
  fs.writeFileSync(file, JSON.stringify({ type: 'session_meta', payload: { id: 'original', cwd: workspace } }) + '\n' +
    message('a', '必须保留旧接口'));
  const original = registry.getSession('codex:original')!;
  return { original, file, message };
}

test('Codex → Antigravity → Codex only transfers missed messages and survives a restart', async t => {
  const home = temp(t);
  const runs: ChatRun[] = [];
  const runner: ChatRunner = async run => {
    runs.push(run);
    return reply('结果' + runs.length, run.agent + '-native');
  };
  const registry = new SessionHubRegistry(home, runner);
  const { original, file, message } = seed(registry, home);
  const { uid } = registry.chats.create(home, original);
  assert.equal(registry.chats.create(home, original).uid, uid);
  registry.chats.send(uid, 'codex', '第一步', 0);
  await done(registry.chats, uid);
  registry.chats.send(uid, 'antigravity', '第二步', 2);
  await done(registry.chats, uid);
  assert.match(runs[0].prompt, /必须保留旧接口/);
  assert.match(runs[1].prompt, /必须保留旧接口[\s\S]+第一步[\s\S]+结果1[\s\S]+第二步/);
  assert.equal(runs[0].nativeId, undefined);
  assert.equal(runs[0].cwd, home);
  fs.appendFileSync(file, message('b', '来自原生窗口的新要求'));
  const reopened = new SessionHubRegistry(home, runner);
  assert.ok(reopened.refreshIndex().some(s => s.uid === uid));
  const added = reopened.chats.sync(uid, 4);
  assert.equal(added.messages.length, 1);
  assert.equal(reopened.chats.sync(uid, 5).messages.length, 0);
  reopened.chats.send(uid, 'codex', '第三步', 5);
  await done(reopened.chats, uid);
  assert.equal(runs[2].nativeId, 'codex-native');
  assert.match(runs[2].prompt, /第二步[\s\S]+结果2[\s\S]+来自原生窗口的新要求[\s\S]+第三步/);
  assert.doesNotMatch(runs[2].prompt, /必须保留旧接口|第一步|结果1/);
  reopened.chats.send(uid, 'codex', '第四步', 7);
  await done(reopened.chats, uid);
  assert.doesNotMatch(runs[3].prompt, /共享会话新增记录|第三步/);
  assert.equal(reopened.getSession(uid)?.messages.length, 10);
  assert.equal(reopened.getSession(uid)?.messages[4].authorAgent, 'antigravity');
  fs.writeFileSync(file, JSON.stringify({ type: 'session_meta', payload: { id: 'original', cwd: home } }) + '\n' + message('changed', '错误历史'));
  assert.match(reopened.chats.sync(uid, 9).shared.warning!, /改写/);
  assert.equal(reopened.getSession(uid)?.messages[0].text, '必须保留旧接口');
  assert.throws(() => reopened.chats.sync('shared:../invalid', 0));
});

test('a paused Codex import migrates compacted progress once without replaying old turns', t => {
  const home = temp(t);
  const registry = new SessionHubRegistry(home);
  const { file, message } = seed(registry, home);
  const line = (row: object) => JSON.stringify(row) + '\n';
  fs.appendFileSync(file, line({ type: 'response_item', payload: { type: 'message', id: 'a1', role: 'assistant',
    content: [{ text: '开始检查' }] } }) +
    line({ type: 'response_item', payload: { type: 'function_call', id: 'fc_1', name: 'send_message_to_user_async',
      status: 'completed', arguments: JSON.stringify({ message: '验证中' }) } }) +
    line({ type: 'response_item', payload: { type: 'message', id: 'a2', role: 'assistant', content: [{ text: '已完成' }] } }) +
    line({ type: 'compacted', payload: { retained_context: { assistant_messages: [{ message_id: 'fc_1', text: '验证中' }] } } }));
  const legacy = registry.getSession('codex:original')!;
  const progress = legacy.messages.splice(2, 1)[0];
  assert.equal(progress.text, '验证中');
  legacy.messages.push(progress);
  fs.appendFileSync(file, message('next', '继续'));
  const { uid, sourceFilePath } = registry.chats.create(home, legacy);
  const stored = JSON.parse(fs.readFileSync(sourceFilePath, 'utf8'));
  stored.summary.shared.warning = stored.sources[0].warning = '原日志历史已改写';
  fs.writeFileSync(sourceFilePath, JSON.stringify(stored));
  const recovered = new SessionHubRegistry(home).chats.sync(uid, 0);
  assert.equal(recovered.shared.warning, undefined);
  assert.deepEqual(recovered.messages.map(m => m.text), ['继续']);
  const reopened = new SessionHubRegistry(home);
  assert.deepEqual(reopened.chats.sync(uid, 1).messages, []);
  fs.appendFileSync(file, message('later', '继续'));
  assert.equal(reopened.chats.sync(uid, 1).messages.length, 1);
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('开始检查', '内容改动') + message('extra', '不应导入'));
  const paused = reopened.chats.sync(uid, 2);
  assert.match(paused.shared.warning!, /Codex.*改写/);
  assert.deepEqual(paused.messages, []);
});

test('CLI echo is ignored, external turns arrive once and are not replayed to their own native session', async t => {
  const home = temp(t);
  const runs: ChatRun[] = [];
  const reg = new SessionHubRegistry(home, async run => {
    runs.push(run);
    return reply('回复', run.agent + '-native');
  });
  const { uid } = reg.chats.create(home);
  reg.chats.send(uid, 'antigravity', '原文', 0);
  await done(reg.chats, uid);
  const dir = path.join(home, '.gemini/antigravity-cli/brain/antigravity-native/.system_generated/logs');
  fs.mkdirSync(dir, { recursive: true });
  const rows = [runs[0].prompt, '回复', '在外面做的修改', '外部已完成'].map((content, i) =>
    JSON.stringify({ type: i % 2 ? 'PLANNER_RESPONSE' : 'USER_INPUT', step_index: i, content }));
  fs.writeFileSync(path.join(dir, 'transcript.jsonl'), rows.join('\n'));
  const synced = reg.chats.sync(uid, 2);
  assert.deepEqual(synced.messages.map(m => m.text), ['在外面做的修改', '外部已完成']);
  assert.deepEqual(reg.chats.sync(uid, 4).messages, []);
  reg.chats.send(uid, 'antigravity', '继续', 4);
  await done(reg.chats, uid);
  assert.doesNotMatch(runs[1].prompt, /在外面做的修改/);
  reg.chats.send(uid, 'codex', '审查', 6);
  await done(reg.chats, uid);
  assert.match(runs[2].prompt, /在外面做的修改/);
  assert.equal(runs[2].prompt.split('原文').length, 2);
});

test('failure and cancellation preserve unfinished turns without advancing cursors and duplicate sends are blocked', async t => {
  const home = temp(t);
  const runs: ChatRun[] = [];
  const registry = new SessionHubRegistry(home, async run => {
    runs.push(run);
    if (runs.length === 3) throw new Error('未登录');
    if (runs.length === 4) {
      run.progress('处理中');
      await new Promise(resolve => run.signal.addEventListener('abort', resolve));
    }
    return reply('回答' + runs.length, run.agent);
  });
  const chat = registry.chats;
  const { uid } = chat.create(home);
  chat.send(uid, 'codex', '一', 0);
  assert.throws(() => chat.send(uid, 'antigravity', '并发', 0), /运行/);
  await done(chat, uid);
  chat.send(uid, 'antigravity', '待同步', 2);
  await done(chat, uid);
  chat.send(uid, 'codex', '失败输入', 4);
  const failed = await done(chat, uid);
  assert.equal(failed.shared.bindings.codex?.through, 2);
  assert.equal(failed.failure?.request, '失败输入');
  chat.send(uid, 'codex', '中止输入', 4);
  await tick();
  assert.equal(chat.sync(uid, 4).running?.preview, '处理中');
  chat.stop(uid);
  assert.match((await done(chat, uid)).failure!.error, /停止/);
  chat.send(uid, 'codex', '继续', 4);
  await done(chat, uid);
  assert.match(runs[4].prompt, /待同步/);
  assert.match(runs[4].prompt, /失败输入[\s\S]*未登录[\s\S]*中止输入[\s\S]*已停止[\s\S]*处理中/);
  assert.equal(chat.sync(uid, 6).shared.bindings.codex?.through, 10);
  const history = registry.getSession(uid)!.messages;
  assert.equal(history.length, 10);
  assert.equal(history[5].run?.status, 'failed');
  assert.equal(history[7].run?.status, 'stopped');
  assert.equal(history[7].text, '处理中');
  const other = chat.create(home);
  assert.equal(chat.sync(other.uid, 0).shared.count, 0);
  assert.equal(chat.sync(other.uid, 0).shared.bindings.codex, undefined);
});

test('real subprocess transport preserves multiline text for both CLI protocols without invoking a shell', async t => {
  const home = temp(t);
  const bin = path.join(home, 'mock.js');
  fs.writeFileSync(bin, [
    "const args = process.argv.slice(2);",
    "const codex = args[0] === 'exec';",
    "const text = codex ? require('fs').readFileSync(0, 'utf8') : args[args.indexOf('--print')+1];",
    "const emit = obj => console.log(JSON.stringify(obj));",
    "if(codex) {",
    "emit({ type: 'thread.started', thread_id: 'codex-123' });",
    "emit({ type: 'item.completed', item: { type: 'reasoning', text: 'private' } });",
    "emit({ type: 'item.completed', item: { type: 'command_execution', command: 'npm test', aggregated_output: 'tests pass', exit_code: 0 } });",
    "emit({ type: 'item.completed', item: { type: 'agent_message', text } });",
    "} else {",
    "emit({event:'init',conversation_id:'agy-123',init:{}});",
    "emit({event:'step_update',step_update:{step_type:'agent_response',step_index:1,state:'ACTIVE',text_delta:'更新'}});",
    "emit({event:'result',result:{status:'SUCCESS',conversation_id:'agy-123',response:text}});",
    "}",
  ].join('\n'));
  const prompt = '测试 $HOME & "quotes"\n第二行';
  for (const agent of ['codex', 'antigravity'] as const) {
    const updates: string[] = [];
    const result = await runChatProcess({ agent, cwd: home, prompt, signal: new AbortController().signal,
      progress: text => updates.push(text) }, bin);
    assert.equal(result.text, prompt);
    assert.equal(result.nativeId, agent === 'codex' ? 'codex-123' : 'agy-123');
    if (agent === 'codex') assert.match(result.tools[0].resultPreview!, /tests pass/);
    assert.ok(!updates.join('').includes('private'));
    const args = chatArgs(agent, prompt, result.nativeId);
    assert.ok(args.includes(agent === 'codex' ? 'resume' : '--conversation'));
    assert.ok(!args.includes('--last') && !args.includes('--continue'));
  }
  assert.throws(() => chatArgs('codex', '', '--last'));
  const stream = new ChatStream(() => {});
  stream.line(JSON.stringify({ type: 'result', is_error: true, result: '请登录' }));
  assert.throws(() => stream.finish(0, ''), /请登录/);
});

test('agy native stream-json handles deltas, tool results, status, and nested conversation ID', () => {
  const updates: string[] = [];
  const stream = new ChatStream(s => updates.push(s));
  const send = (data: object) => stream.line(JSON.stringify(data));
  send({ event: 'init', conversation_id: 'agy-1', init: { permission_mode: 'request-review' } });
  send({ event: 'step_update', step_update: { step_type: 'tool', state: 'DONE', step_index: 1,
    tool_name: 'run_command', tool_info: { parameters: { CommandLine: 'npm test' }, output: '2 tests passed' } } });
  send({ event: 'step_update', step_update: { step_type: 'agent_response', state: 'ACTIVE', step_index: 2, text_delta: '已' } });
  send({ event: 'step_update', step_update: { step_type: 'agent_response', state: 'DONE', step_index: 2, text_delta: '就绪' } });
  send({ event: 'step_update', step_update: { step_type: 'checkpoint', text_delta: 'private' } });
  assert.deepEqual(updates, ['已', '已就绪']);
  send({ event: 'result', result: { conversation_id: 'agy-1', status: 'SUCCESS', response: '已就绪\n' } });
  const answer = stream.finish(0, '');
  assert.equal(answer.nativeId, 'agy-1');
  assert.equal(answer.text, '已就绪');
  assert.match(answer.tools[0].resultPreview!, /2 tests passed/);
  const fail = new ChatStream(() => {});
  fail.line(JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'partial' } }));
  assert.throws(() => fail.finish(0, ''), /中断/);
  fail.line(JSON.stringify({ event: 'result', result: { status: 'ERROR', error: 'Permission denied' } }));
  assert.throws(() => fail.finish(0, ''), /Permission denied/);
});

test('desktop transfer works without a CLI and imports only the ticketed exchange, including after restart', t => {
  const home = temp(t);
  const registry = new SessionHubRegistry(home, async () => { throw new Error('No CLI calls'); });
  const { uid } = registry.chats.create(home);
  const prompt = registry.chats.prepareDesktop(uid, 'antigravity', '继续测试');
  assert.match(prompt, /^\[Hub GUI /);
  assert.equal(registry.chats.sync(uid, 0).desktop, 'antigravity');
  assert.throws(() => registry.chats.send(uid, 'codex', '并发消息', 0), /桌面端/);
  const dir = path.join(registry.paths.antigravityBrainDir, 'desktop-id', '.system_generated', 'logs');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'transcript.jsonl');
  const row = (content: string, i: number) => JSON.stringify({ type: i % 2 ? 'PLANNER_RESPONSE' : 'USER_INPUT', step_index: i, content }) + '\n';
  fs.writeFileSync(file, row('私有消息', 0) + row('无关回复', 1) + row('<USER_REQUEST>\n' + prompt + '\n</USER_REQUEST>', 2));
  assert.equal(registry.chats.sync(uid, 0).messages.length, 0);
  fs.appendFileSync(file, row('测试已完成', 3) + row('下一条无关消息', 4) + row('无关回复', 5));
  const saved = new SessionHubRegistry(home).chats.sync(uid, 0);
  assert.deepEqual(saved.messages.map(m => m.text), ['继续测试', '测试已完成']);
  assert.equal(saved.desktop, undefined);
  assert.equal(saved.shared.bindings.antigravity, undefined);
  assert.equal(registry.chats.sync(uid, 2).messages.length, 0);
  registry.chats.prepareDesktop(uid, 'codex', '新请求');
  registry.chats.cancelDesktop(uid);
  assert.equal(registry.chats.sync(uid, 2).desktop, undefined);
});

test('Codex desktop ticket sync ignores progress and unrelated conversations', t => {
  const home = temp(t);
  const reg = new SessionHubRegistry(home);
  const { uid } = reg.chats.create(home);
  const prompt = reg.chats.prepareDesktop(uid, 'codex', '检查');
  fs.mkdirSync(reg.paths.codexSessionsDir, { recursive: true });
  const file = path.join(reg.paths.codexSessionsDir, 'rollout-desktop.jsonl');
  const row = (role: string, text: string, phase?: string) => JSON.stringify({ type: 'response_item',
    payload: { type: 'message', role, phase, content: [{ text }] } }) + '\n';
  fs.writeFileSync(file, JSON.stringify({ type: 'session_meta', payload: { id: 'desktop', cwd: home } }) + '\n' +
    row('user', prompt) + row('assistant', '正在检查', 'commentary'));
  assert.equal(reg.chats.sync(uid, 0).messages.length, 0);
  fs.appendFileSync(file, row('assistant', '检查完成', 'final_answer'));
  const result = reg.chats.sync(uid, 0);
  assert.equal(result.desktop, undefined);
  assert.deepEqual(result.messages.map(m => m.text), ['检查', '正在检查', '检查完成']);
  assert.equal(reg.chats.sync(uid, 3).messages.length, 0);
});

test('paired older history sorts before newer seed messages and filters hook notices', t => {
  const home = temp(t);
  const reg = new SessionHubRegistry(home);
  const agDir = path.join(reg.paths.antigravityBrainDir, 'ag-newer', '.system_generated', 'logs');
  fs.mkdirSync(agDir, { recursive: true });
  const agFile = path.join(agDir, 'transcript.jsonl');
  const agRow = (type: string, step: number, ts: string, content: string) =>
    JSON.stringify({ type, step_index: step, created_at: ts, content }) + '\n';
  fs.writeFileSync(agFile,
    agRow('USER_INPUT', 0, '2026-12-22T03:50:42Z', '你去继续') +
    agRow('PLANNER_RESPONSE', 1, '2026-12-22T03:55:56Z', '已恢复') +
    agRow('USER_INPUT', 2, '2026-12-22T03:57:39Z', '能再绑定吗') +
    agRow('PLANNER_RESPONSE', 3, '2026-12-22T03:57:55Z', '需要先断开'));

  fs.mkdirSync(reg.paths.codexSessionsDir, { recursive: true });
  const cxFile = path.join(reg.paths.codexSessionsDir, 'rollout-older.jsonl');
  const cxRow = (id: string, role: string, ts: string, text: string) =>
    JSON.stringify({ type: 'response_item', timestamp: ts, payload: { type: 'message', id, role, content: [{ text }] } }) + '\n';
  fs.writeFileSync(cxFile,
    JSON.stringify({ type: 'session_meta', payload: { id: 'older', cwd: home } }) + '\n' +
    cxRow('u1', 'user', '2026-12-22T03:43:53.583Z', '清理吧') +
    cxRow('a1', 'assistant', '2026-12-22T03:44:22.923Z', '已清理'));

  const agSession = reg.getSession('antigravity:ag-newer')!;
  const cxSession = reg.getSession('codex:older')!;
  const thread = reg.chats.create(home, agSession);
  reg.chats.linkApps('link-1', fs.realpathSync(home), [cxSession, agSession], thread.uid);

  fs.appendFileSync(agFile,
    agRow('USER_INPUT', 4, '2026-12-22T04:00:16Z', '为什么没有这条聊天') +
    agRow('USER_INPUT', 5, '2026-12-22T04:00:16Z', '【Session Hub · 来自 Codex · 同步批次 1F2DF99D · 2 条摘录】\nCodex「已清理」') +
    agRow('PLANNER_RESPONSE', 6, '2026-12-22T04:00:30Z', '现在排好序了'));

  const synced = reg.chats.sync(thread.uid, 2);
  assert.deepEqual(synced.messages.map(m => m.text), ['为什么没有这条聊天', '现在排好序了']);
  const full = reg.getSession(thread.uid)!;
  assert.deepEqual(full.messages.map(m => m.text), [
    '清理吧',
    '已清理',
    '你去继续',
    '已恢复',
    '能再绑定吗',
    '需要先断开',
    '为什么没有这条聊天',
    '现在排好序了',
  ]);
});

test('先提交问题，再执行 CLI，失败后换端只接收摘要和可查的工具记录', async t => {
  const home = temp(t);
  const runs: ChatRun[] = [];
  const output = 'x'.repeat(14000) + 'FAIL_DETAIL' + 'y'.repeat(12000) + ' token=secret_value';
  const registry = new SessionHubRegistry(home, async run => {
    runs.push(run);
    if (runs.length === 1) {
      const stream = new ChatStream(run.progress, run.event);
      const item = (item: object, phase = 'completed') => stream.line(JSON.stringify({ type: 'item.' + phase, item }));
      item({ type: 'reasoning', text: 'HIDDEN_CONTENT' });
      item({ type: 'agent_message', text: '最初进度' });
      item({ type: 'file_change', id: 'patch', changes: [{path: 'src/test.ts', kind: 'update'}], status: 'completed' });
      item({ type: 'command_execution', id: 'cmd', command: 'npm test' }, 'started');
      item({ type: 'command_execution', id: 'cmd', command: 'npm test', exit_code: 1, aggregated_output: output });
      item({ type: 'agent_message', text: '半截回复' });
      throw Error('额度耗尽 token=secret_value');
    }
    return reply('已接手', 'ag-trace');
  });
  const { uid, sourceFilePath } = registry.chats.create(home);
  registry.chats.saveConstraints(uid, '保留接口');
  const first = registry.chats.send(uid, 'codex', '实现登录', 0);
  assert.equal(runs.length, 0);
  assert.equal(first.messages[0].text, '实现登录');
  const onDisk = JSON.parse(fs.readFileSync(sourceFilePath, 'utf8'));
  assert.equal(onDisk.messages[0].text, '实现登录');
  assert.ok(onDisk.pendingRun.id);
  const failed = await done(registry.chats, uid);
  const facts = failed.shared.lastRun!;
  assert.equal(facts.status, 'failed');
  assert.equal(facts.tools, 2);
  assert.match(facts.lastTest!, /npm test.*退出码 1/);
  assert.ok(facts.writes.includes('src/test.ts'));
  assert.equal(failed.messages[1].text, '半截回复');
  assert.equal(failed.shared.bindings.codex, undefined);
  const raw = fs.readFileSync(facts.trace!, 'utf8');
  assert.match(raw, /最初进度[\s\S]*FAIL_DETAIL[\s\S]*半截回复[\s\S]*额度耗尽/);
  assert.doesNotMatch(raw, /HIDDEN_CONTENT|secret_value/);
  assert.doesNotMatch(fs.readFileSync(sourceFilePath, 'utf8'), /FAIL_DETAIL|secret_value/);
  if (process.platform !== 'win32') assert.equal(fs.statSync(facts.trace!).mode & 0o077, 0);
  const retry = registry.chats.preview(uid, 'antigravity', '实现登录');
  assert.equal(retry.split('实现登录').length, 2);
  const second = registry.chats.preview(uid, 'antigravity', '继续');
  registry.chats.send(uid, 'antigravity', '继续', 2);
  await done(registry.chats, uid);
  assert.equal(runs[1].prompt, second);
  assert.ok(second.includes(facts.trace!));
  assert.match(second, /保留接口[\s\S]*实现登录[\s\S]*额度耗尽[\s\S]*src\/test.ts[\s\S]*半截回复/);
  assert.doesNotMatch(second, /FAIL_DETAIL|secret_value|HIDDEN_CONTENT/);
  const restored = new SessionHubRegistry(home);
  const saved = restored.chats.sync(uid, 0);
  assert.equal(saved.messages.length, 4);
  assert.equal(saved.messages[1].run?.status, 'failed');
  assert.equal(saved.shared.bindings.antigravity!.through, 4);
  assert.equal(saved.shared.constraints, '保留接口');
  const next = restored.chats.preview(uid, 'antigravity', '下一步');
  assert.match(next, /保留接口/);
  assert.doesNotMatch(next, /半截回复|实现登录/);
  restored.chats.saveConstraints(uid, '');
  assert.doesNotMatch(restored.chats.preview(uid, 'antigravity', '继续'), /保留接口/);
});

test('子进程退出后重启，按同一轮的日志恢复一次，保持既有游标和半截输出', async t => {
  const home = temp(t);
  const reg = new SessionHubRegistry(home, async () => reply('首轮成功', 'ag-native'));
  const { uid, sourceFilePath } = reg.chats.create(home);
  reg.chats.send(uid, 'antigravity', '首轮', 0);
  await done(reg.chats, uid);
  const { spawnSync } = await import('node:child_process');
  const child = spawnSync(process.execPath, ['-e', [
    'const {SessionHubRegistry}=require(' + JSON.stringify(require.resolve('../src/core/registry')) + ')',
    'const reg=new SessionHubRegistry(process.argv[1], async run=>{',
    ' run.progress("前半"); run.progress("前半后半");',
    ' run.event({kind:"tool",tool:{name:"patch",kind:"file_write",summary:"file.ts"}});',
    ' process.exit(38);',
    '});',
    'reg.chats.send(process.argv[2],"antigravity","第二轮",2)',
  ].join('\n'), home, uid], { encoding: 'utf8', timeout: 5000 });
  assert.equal(child.status, 38, child.stderr);
  const state = JSON.parse(fs.readFileSync(sourceFilePath, 'utf8'));
  const file = path.join(path.dirname(sourceFilePath), 'traces', state.pendingRun.id + '.jsonl');
  fs.appendFileSync(file, '{"kind":"progress","text":"');
  for (let i = 0; i < 2; i++) {
    const restored = new SessionHubRegistry(home);
    const step = restored.chats.sync(uid, 0);
    assert.equal(step.shared.bindings.antigravity?.through, 2);
    assert.deepEqual(step.messages.map(m => m.text), ['首轮', '首轮成功', '第二轮', '前半后半']);
    assert.equal(step.shared.lastRun?.status, 'interrupted');
    assert.equal(step.failure?.request, '第二轮');
    assert.match(restored.chats.preview(uid, 'codex', '接手'), /第二轮[\s\S]*意外中断[\s\S]*file.ts[\s\S]*前半后半/);
  }
});

test('兼容旧版 pending 和没有执行记录的普通历史', async t => {
  const home = temp(t);
  const seed = new SessionHubRegistry(home, async () => reply('旧回答', 'cx-old'));
  const { uid, sourceFilePath } = seed.chats.create(home);
  seed.chats.send(uid, 'codex', '旧提问', 0);
  await done(seed.chats, uid);
  const data = JSON.parse(fs.readFileSync(sourceFilePath, 'utf8'));
  delete data.summary.shared.lastRun;
  delete data.messages[1].run;
  data.pending = '旧版未完成';
  fs.writeFileSync(sourceFilePath, JSON.stringify(data));
  const restored = new SessionHubRegistry(home);
  const result = restored.chats.sync(uid, 0);
  assert.deepEqual(result.messages.slice(0, 2), data.messages);
  assert.equal(result.messages[2].text, data.pending);
  assert.equal(result.messages[3].run?.status, 'interrupted');
  assert.equal(result.shared.bindings.codex?.through, 2);
});

test('Antigravity 增量流保存多个公开步骤，输入、错误和结构化输出落盘，不存私有事件', async t => {
  const home = temp(t);
  const reg = new SessionHubRegistry(home, async run => {
    const stream = new ChatStream(run.progress, run.event);
    const step = (data: object) => stream.line(JSON.stringify({ event: 'step_update', step_update: data }));
    step({ step_type: 'agent_response', step_index: 1, text_delta: '准备测试' });
    step({ step_type: 'checkpoint', step_index: 2, text_delta: 'hidden-data' });
    step({ step_type: 'tool', state: 'ACTIVE', step_index: 3, tool_name: 'run_command', tool_info: { parameters: {CommandLine: 'npm test'} } });
    step({ step_type: 'tool', state: 'DONE', step_index: 3, tool_name: 'run_command',
      tool_info: { output: { exit_code: 0, stdout: 'TEST_RESULT' } } });
    step({ step_type: 'agent_response', step_index: 4, text_delta: '验证' });
    step({ step_type: 'agent_response', step_index: 4, text_delta: '结束' });
    stream.line(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', conversation_id: 'ag', response: '最终答复' } }));
    return stream.finish(0, '');
  });
  const { uid } = reg.chats.create(home);
  reg.chats.send(uid, 'antigravity', '开始', 0);
  const result = await done(reg.chats, uid);
  assert.equal(result.messages[1].text, '最终答复');
  assert.equal(result.shared.lastRun!.tools, 1);
  assert.match(result.shared.lastTest!, /退出码 0/);
  const log = fs.readFileSync(result.shared.lastRun!.trace!, 'utf8');
  assert.match(log, /准备测试[\s\S]*npm test[\s\S]*TEST_RESULT[\s\S]*验证[\s\S]*结束[\s\S]*最终答复/);
  assert.doesNotMatch(log, /hidden-data/);
});

test('Codex 未收到完成事件时保留可见进度，即使退出码是 0', () => {
  let progress = '';
  const stream = new ChatStream(text => { progress = text; });
  stream.line(JSON.stringify({ type: 'turn.started' }));
  stream.line(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: '进行中' } }));
  assert.throws(() => stream.finish(0, ''), /结果流中断/);
  assert.equal(progress, '进行中');
});

test('长工具输出只进入本地执行记录，跨端保留失败状态和 Git 快照', async t => {
  const home = temp(t);
  const cwd = path.join(home, 'project');
  const { execFileSync } = await import('node:child_process');
  execFileSync('git', ['init', '-q', cwd]);
  fs.writeFileSync(path.join(cwd, 'existing.txt'), 'old');
  const output = 'log-start' + 'x'.repeat(280000) + 'log-end';
  const registry = new SessionHubRegistry(home, async run => {
    const stream = new ChatStream(run.progress, run.event);
    stream.line(JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', command: 'npm test',
      aggregated_output: output, exit_code: 1 } }));
    run.progress('尚未完成' + '字'.repeat(26000));
    throw Error('测试遇到错误');
  });
  const { uid } = registry.chats.create(cwd);
  registry.chats.send(uid, 'codex', '运行测试', 0);
  const state = (await done(registry.chats, uid)).shared.lastRun!;
  assert.ok(state.git?.includes('?? existing.txt'));
  assert.deepEqual(state.writes, []);
  assert.ok(fs.readFileSync(state.trace!, 'utf8').includes(output));
  const prompt = registry.chats.preview(uid, 'antigravity', '接手');
  assert.ok(prompt.includes(state.trace!));
  assert.match(prompt, /测试遇到错误/);
  assert.doesNotMatch(prompt, /log-start|log-end/);
});

test('失败进程的完整错误写入执行记录，界面与交接只取摘要', async t => {
  const home = temp(t);
  const bin = path.join(home, 'error.js');
  fs.writeFileSync(bin, "console.error('BEGIN_DIAGNOSTIC password=secret_value ' + 'x'.repeat(5000) + ' END_DIAGNOSTIC'); process.exitCode=1;");
  const reg = new SessionHubRegistry(home, run => runChatProcess(run, bin));
  const { uid } = reg.chats.create(home);
  reg.chats.send(uid, 'codex', '验证报错', 0);
  const result = await done(reg.chats, uid);
  const log = fs.readFileSync(result.shared.lastRun!.trace!, 'utf8');
  assert.match(log, /BEGIN_DIAGNOSTIC.*END_DIAGNOSTIC/);
  assert.doesNotMatch(log, /secret_value/);
  assert.doesNotMatch(result.failure!.error, /BEGIN_DIAGNOSTIC/);
  assert.doesNotMatch(reg.chats.preview(uid, 'antigravity', '继续'), /BEGIN_DIAGNOSTIC/);
});
