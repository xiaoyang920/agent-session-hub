import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execSync } from 'node:child_process';
import test, { type TestContext } from 'node:test';
import { SessionHubRegistry } from '../src/core/registry';
import { HistoryPanel } from '../src/core/history-panel';
import { selectTurns } from '../src/core/native-hook';

const row = (obj: unknown) => JSON.stringify(obj) + '\n';
const message = (role: string, text: string) => row({ type: 'response_item', payload: {
  type: 'message', role, content: [{ type: 'input_text', text }],
} });
function setup(t: TestContext) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'app bridge ')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const reg = new SessionHubRegistry(home);
  const cx = path.join(reg.paths.codexSessionsDir, 'cx.jsonl');
  const ag = path.join(reg.paths.antigravityBrainDir, 'ag/.system_generated/logs/transcript.jsonl');
  const agConfig = path.join(home, '.gemini/config/hooks.json');
  const cxConfig = path.join(home, '.codex/hooks.json');
  for (const f of [cx, ag, agConfig]) fs.mkdirSync(path.dirname(f), { recursive: true });
  const header = row({ type: 'session_meta', payload: { id: 'cx', cwd: home } });
  fs.writeFileSync(cx, header + message('user', '必须兼容旧客户端') + message('developer', 'private') +
    message('assistant', '已完成界面 token=private') + row({ type: 'response_item', payload: { type: 'function_call_output', output: 'private' } }));
  fs.writeFileSync(ag, row({ type: 'USER_INPUT', content: '<USER_REQUEST>检查登录</USER_REQUEST><ADDITIONAL_METADATA>private</ADDITIONAL_METADATA>' }) +
    row({ type: 'PLANNER_RESPONSE', content: '登录已修好' }) + row({ type: 'SYSTEM_MESSAGE', content: 'private' }));
  const unrelated = { hooks: [{ type: 'command', command: 'echo preserved' }] };
  fs.writeFileSync(cxConfig, row({ hooks: { UserPromptSubmit: [unrelated] } }));
  fs.writeFileSync(agConfig, row({ another: { Stop: [] } }));
  reg.refreshIndex();
  const c = reg.getSession('codex:cx')!;
  const a = reg.getSession('antigravity:ag')!;
  a.workspacePath = home;
  const read = (f: string) => JSON.parse(fs.readFileSync(f, 'utf8'));
  const codex = { hook_event_name: 'UserPromptSubmit', session_id: 'cx', cwd: home, transcript_path: cx };
  const gravity = { hookEventName: 'PreInvocation', conversationId: 'ag', workspacePaths: [home], transcriptPath: ag, invocationNum: 0 };
  const invoke = (event: object) => {
    const cmd = 'session_id' in event ? read(cxConfig).hooks.UserPromptSubmit[1].hooks[0].command :
      read(agConfig)['agent-session-hub'].PreInvocation[0].command;
    return JSON.parse(execSync(cmd, { cwd: home, input: JSON.stringify(event), encoding: 'utf8', timeout: 4000 }));
  };
  return { home, reg, cx, ag, cxConfig, agConfig, c, a, codex, gravity, invoke, read, unrelated, header };
}

test('installed App hooks work with Hub closed, exchange silent deltas and preserve unrelated hooks', t => {
  const { home, reg, cx, ag, c, a, codex, gravity, invoke, read, cxConfig, agConfig, unrelated, header } = setup(t);
  const [pair] = reg.bridge.connect(c, a);
  assert.throws(() => reg.bridge.connect(c, a), /关联/);
  assert.deepEqual(invoke({ ...codex, session_id: 'other' }), {});
  assert.deepEqual(invoke({ ...codex, agent_id: 'subagent' }), {});
  assert.deepEqual(invoke({ ...gravity, rootConversationId: 'parent' }), {});
  assert.deepEqual(invoke({ ...gravity, transcriptPath: cx }), {});
  const first = invoke(gravity).injectSteps[0].systemMessage.systemMessage;
  assert.match(first, /必须兼容旧客户端/);
  assert.match(first, /已完成界面/);
  assert.doesNotMatch(first, /private/);
  assert.deepEqual(invoke({ ...gravity, invocationNum: 1 }), {});
  const second = invoke(codex).hookSpecificOutput;
  assert.equal(second.hookEventName, 'UserPromptSubmit');
  assert.match(second.additionalContext, /登录已修好/);
  assert.doesNotMatch(second.additionalContext, /private/);
  assert.deepEqual(invoke(codex), {});
  fs.appendFileSync(cx, message('developer', second.additionalContext) + message('user', '新的需求') + message('assistant', '修订完成'));
  const third = invoke(gravity).injectSteps[0].systemMessage.systemMessage;
  assert.match(third, /新的需求/);
  assert.doesNotMatch(third, /登录已修好|必须兼容/);
  fs.appendFileSync(ag, row({ type: 'SYSTEM_MESSAGE', content: third }) + '{"type":"PLANNER_RESPONSE","content":"');
  assert.deepEqual(invoke(codex), {});
  fs.appendFileSync(ag, '补充测试"}\n');
  assert.match(invoke(codex).hookSpecificOutput.additionalContext, /补充测试/);
  const updated = new SessionHubRegistry(home);
  const status = updated.bridge.list()[0].status;
  assert.ok(status.codex.injected && status.antigravity.injected);
  const timeline = updated.chats.sync(pair.thread, 0);
  assert.ok(timeline.messages.some(m => m.text === '修订完成' && m.authorAgent === 'codex'));
  assert.ok(timeline.messages.some(m => m.text === '补充测试' && m.authorAgent === 'antigravity'));
  const newLog = path.join(path.dirname(cx), 'rollover-cx.jsonl');
  fs.writeFileSync(newLog, header + message('user', '压缩后继续'));
  invoke({ ...codex, transcript_path: newLog });
  assert.match(invoke(gravity).injectSteps[0].systemMessage.systemMessage, /压缩后继续/);
  updated.bridge.disconnect(pair.id);
  assert.deepEqual(read(cxConfig).hooks.UserPromptSubmit, [unrelated]);
  assert.deepEqual(read(agConfig), { another: { Stop: [] } });
  fs.appendFileSync(ag, row({ type: 'PLANNER_RESPONSE', content: '断开后消息' }));
  assert.equal(updated.chats.sync(pair.thread, timeline.messages.length).messages.length, 0);
});

test('pairing rejects another workspace and malformed config without replacing existing settings', t => {
  const { reg, c, a, agConfig, cxConfig } = setup(t);
  const old = fs.readFileSync(cxConfig);
  assert.throws(() => reg.bridge.connect(c, { ...a, workspacePath: '/' }), /目录/);
  fs.writeFileSync(agConfig, 'invalid');
  assert.throws(() => reg.bridge.connect(c, a));
  assert.deepEqual(fs.readFileSync(cxConfig), old);
  assert.equal(fs.readFileSync(agConfig, 'utf8'), 'invalid');
  assert.deepEqual(reg.bridge.list(), []);
});

test('smart hook selection bounds oversized turns and retains the latest request and result', () => {
  const text = JSON.stringify(selectTurns([{ role: 'user', text: '必须保留接口' },
    { role: 'user', text: '最新要求' + 'a'.repeat(50000) },
    { role: 'assistant', phase: 'commentary', text: 'private' },
    { role: 'assistant', text: 'b'.repeat(50000) + '最终结果' }]));
  assert.ok(text.length < 10000);
  assert.match(text, /最新要求/);
  assert.match(text, /最终结果/);
  assert.match(text, /必须保留接口/);
  assert.doesNotMatch(text, /private/);
});

test('a workspace change suspends both directions, even when settings later become invalid', t => {
  const { reg, c, a, gravity, invoke, codex, agConfig } = setup(t);
  const [pair] = reg.bridge.connect(c, a);
  assert.deepEqual(invoke({ ...gravity, workspacePaths: ['/'] }), {});
  assert.match(reg.bridge.list()[0].status.antigravity.error!, /目录/);
  assert.deepEqual(invoke(codex), {});
  assert.deepEqual(invoke(gravity), {});
  fs.writeFileSync(agConfig, '{');
  assert.throws(() => reg.bridge.disconnect(pair.id), /已断开/);
  assert.deepEqual(reg.bridge.list(), []);
  assert.deepEqual(invoke(codex), {});
});

test('silent receipts require native evidence and do not loop back as user requests', t => {
  const { reg, c, a, gravity, invoke, codex, ag, cx } = setup(t);
  const [pair] = reg.bridge.connect(c, a);
  assert.ok(pair.status.antigravity.pending);
  const full = path.join(path.dirname(ag), 'transcript_full.jsonl');
  fs.copyFileSync(ag, full);
  const result = invoke({ ...gravity, transcriptPath: full });
  assert.equal(result.injectSteps.length, 1);
  assert.deepEqual(Object.keys(result.injectSteps[0]), ['systemMessage']);
  const notice = result.injectSteps[0].systemMessage.systemMessage;
  const first = reg.bridge.list()[0].status.antigravity;
  assert.equal(first.recorded, false);
  assert.equal(first.replied, false);
  assert.equal(first.pending, 0);
  assert.match(first.batch!, /^[0-9A-F]{8}$/);
  assert.ok(notice.includes(first.batch!) && notice.includes('已完成界面'));
  assert.doesNotMatch(notice, /private/);
  fs.appendFileSync(ag, row({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: first.batch }));
  assert.equal(reg.bridge.list()[0].status.antigravity.recorded, false);
  fs.appendFileSync(ag, row({ type: 'SYSTEM_MESSAGE', source: 'SYSTEM_SDK', content: notice }));
  assert.equal(reg.bridge.list()[0].status.antigravity.recorded, true);
  assert.equal(reg.bridge.list()[0].status.antigravity.replied, false);
  fs.appendFileSync(ag, row({ type: 'PLANNER_RESPONSE', content: '本次批次 ' + first.batch }));
  assert.ok(reg.bridge.list()[0].status.antigravity.replied);
  const reverse = invoke(codex);
  assert.equal(reverse.systemMessage, undefined);
  assert.match(reverse.hookSpecificOutput.additionalContext, /来自 Antigravity/);
  assert.match(reverse.hookSpecificOutput.additionalContext, /本次批次/);
  assert.doesNotMatch(reverse.hookSpecificOutput.additionalContext, /已完成界面|自动同步的历史引用/);
  assert.equal(reg.bridge.list()[0].status.codex.recorded, false);
  fs.appendFileSync(cx, message('developer', reverse.hookSpecificOutput.additionalContext));
  assert.equal(reg.bridge.list()[0].status.codex.recorded, true);
  assert.deepEqual(invoke(gravity), {});
});


test('paired browser panels serve earlier turns, refresh both sources, and revoke access on unlink', async t => {
  const { reg, c, a, cx, ag, home } = setup(t);
  const adapter = reg.getAdapter('antigravity')!;
  const read = adapter.readSession.bind(adapter);
  adapter.readSession = (...args) => ({ ...read(...args)!, workspacePath: home });
  const [link] = reg.bridge.connect(c, a);
  const server = new HistoryPanel(reg, home);
  await server.start(0);
  t.after(() => server.close());
  const url = new URL(server.url(link.id));
  const request = (headers: Record<string, string>) => fetch(url.origin + '/history', { headers });
  const key = { 'X-Session-Link': url.hash.slice(1) };
  assert.equal((await request({})).status, 403);
  assert.equal((await request({ ...key, Origin: 'https://example.org' })).status, 403);
  assert.equal((await request({ 'X-Session-Link': '0'.repeat(36) })).status, 410);
  const first = await request(key);
  assert.equal(first.status, 200);
  const raw = await first.text();
  assert.doesNotMatch(raw, /private/);
  assert.match(raw, /必须兼容旧客户端/);
  assert.match(raw, /登录已修好/);
  const headers = { ...key, 'If-None-Match': first.headers.get('etag')! };
  assert.equal((await request(headers)).status, 304);
  fs.appendFileSync(cx, message('user', 'A'.repeat(17000) + '原文结尾'));
  fs.appendFileSync(ag, row({ type: 'USER_INPUT', content: '【Session Hub · 来自 Codex · 同步批次 ABCDEFFF】自动引用' }) +
    Array.from({length: 61}, (_, i) => row({ type: 'PLANNER_RESPONSE', step_index: i + 2, content: '后续回复' + i })).join(''));
  const changed = await request(headers);
  const payload = await changed.text();
  assert.doesNotMatch(payload, /自动引用/);
  assert.match(payload, /原文结尾/);
  assert.match(payload, /后续回复60/);
  assert.equal(JSON.parse(payload).rows.length, 66);
  reg.bridge.disconnect(link.id);
  assert.equal((await request(key)).status, 410);
});

test('已配对脚本原地升级，预览不消费队列，中间工具回调不注入，同一批只交付一次', t => {
  const { reg, home, c, a, gravity, invoke, cx, agConfig, cxConfig } = setup(t);
  const [pair] = reg.bridge.connect(c, a);
  const root = path.join(reg.paths.hubDataDir, 'bridge');
  const files = [agConfig, cxConfig, path.join(root, pair.id, 'antigravity.json'), path.join(root, 'links.json')];
  const before = files.map(f => fs.readFileSync(f));
  fs.writeFileSync(path.join(root, 'native-hook.js'), '// previous build');
  const updated = new SessionHubRegistry(home);
  updated.bridge.upgradeHooks();
  assert.deepEqual(files.map(f => fs.readFileSync(f)), before);
  assert.equal(invoke(gravity).injectSteps.length, 1);
  fs.appendFileSync(cx, message('user', '新增需求') + message('assistant', '新增答复'));
  assert.deepEqual(invoke({ ...gravity, invocationNum: 2 }), {});
  const pending = () => updated.bridge.list()[0].status.antigravity.pending;
  assert.equal(pending(), 2);
  assert.equal(pending(), 2);
  const next = invoke(gravity);
  assert.equal(next.injectSteps.length, 1);
  assert.match(next.injectSteps[0].systemMessage.systemMessage, /新增答复/);
  assert.doesNotMatch(JSON.stringify(next), /userMessage|必须兼容/);
  assert.equal(pending(), 0);
  assert.deepEqual(invoke(gravity), {});
});

test('复制前缀的日志分卷不回放旧问题，重复提问仍能作为新消息送达', t => {
  const { reg, c, a, gravity, codex, invoke, cx } = setup(t);
  reg.bridge.connect(c, a);
  invoke(gravity);
  const next = path.join(path.dirname(cx), 'rollover-cx.jsonl');
  fs.copyFileSync(cx, next);
  fs.appendFileSync(next, message('user', '必须兼容旧客户端'));
  invoke({ ...codex, transcript_path: next });
  const output = invoke(gravity).injectSteps[0].systemMessage.systemMessage;
  assert.match(output, /必须兼容旧客户端/);
  assert.doesNotMatch(output, /已完成界面/);
  assert.deepEqual(invoke(gravity), {});
});

test('Codex 工具摘要去重、仅保留最新计划；预览无副作用，原始输出仅按批存于本机', t => {
  const { reg, cx, c, a, invoke, gravity } = setup(t);
  const [pair] = reg.bridge.connect(c, a);
  invoke(gravity);
  const call = (name: string, args: object, call_id: string) => row({ type: 'response_item',
    payload: { type: 'function_call', name, arguments: JSON.stringify(args), call_id } });
  fs.appendFileSync(cx, message('user', '修复权限') +
    row({ type: 'response_item', payload: { type: 'reasoning', content: 'PRIVATE_REASONING' } }) +
    row({ type: 'response_item', payload: { type: 'message', role: 'assistant', phase: 'commentary', content: '定位到 session token=secret123' } }) +
    call('update_plan', { plan: [{ status: 'pending', step: 'OLD_PLAN' }] }, '0') +
    call('read_file', { path: 'auth.ts' }, '1') + call('read_file', { path: 'auth.ts' }, '2') +
    call('exec_command', { cmd: 'rg quotaError src' }, '3') +
    call('exec_command', { cmd: 'npm test' }, '4') +
    row({ type: 'response_item', payload: { type: 'function_call_output', call_id: '4', output: 'Process exited with code 2\nRAW_OUTPUT TS2339 token=secret123' } }) +
    row({ type: 'response_item', payload: { type: 'custom_tool_call', name: 'apply_patch', input: '*** Update File: src/view.ts\n+PATCH_CONTENT' } }) +
    call('update_plan', { plan: [{ status: 'in_progress', step: '补充断言' }] }, '5') + message('assistant', '尚有失败'));
  const traces = path.join(reg.paths.hubDataDir, 'threads', pair.thread.slice(7), 'traces');
  const files = () => fs.existsSync(traces) ? fs.readdirSync(traces).filter(f => f.startsWith('native-')) : [];
  assert.equal(reg.bridge.list()[0].status.antigravity.pending, 3);
  assert.equal(files().length, 0);
  const text = invoke(gravity).injectSteps[0].systemMessage.systemMessage;
  for (const token of ['执行摘要', '定位到', 'npm test · 退出码 2', 'TS2339', 'src/view.ts', 'rg quotaError', '进行中 补充断言', '尚有失败'])
    assert.ok(text.includes(token), text);
  assert.equal(text.split('auth.ts').length, 2);
  assert.doesNotMatch(text, /OLD_PLAN|RAW_OUTPUT|PATCH_CONTENT|PRIVATE_REASONING|secret123/);
  assert.deepEqual(invoke(gravity), {});
  assert.equal(files().length, 1);
  const trace = path.join(traces, files()[0]);
  assert.ok(text.includes(files()[0]));
  assert.equal(reg.bridge.list()[0].status.antigravity.trace, trace);
  const local = fs.readFileSync(trace, 'utf8');
  assert.match(local, /RAW_OUTPUT/);
  assert.match(local, /PATCH_CONTENT/);
  assert.doesNotMatch(local, /PRIVATE_REASONING|secret123/);
  if (process.platform !== 'win32') assert.equal(fs.statSync(trace).mode & 0o777, 0o600);
});

test('Antigravity 组合步骤、通用退出码和延迟返回跨批次衔接，工具回调不重复注入', t => {
  const { reg, c, a, ag, invoke, codex } = setup(t);
  reg.bridge.connect(c, a);
  invoke(codex);
  fs.appendFileSync(ag, row({ type: 'USER_INPUT', content: '做测试' }) +
    row({ type: 'PLANNER_RESPONSE', content: '正在排查', thinking: 'DO_NOT_EXPORT', tool_calls: [
      { name: 'update_steps', args: { steps: JSON.stringify([{ status: 'done', title: '基础检查' }]) } },
      { name: 'write_file', args: { Path: 'form.ts', Content: 'DO_NOT_EXPORT' } },
      { name: 'run_command', args: { CommandLine: 'npm test' } },
    ] }) + row({ type: 'GENERIC', content: 'ok' }) + row({ type: 'GENERIC', content: 'ok' }));
  const first = invoke(codex).hookSpecificOutput.additionalContext;
  assert.match(first, /正在排查/);
  assert.match(first, /已完成 基础检查/);
  assert.match(first, /form.ts/);
  assert.match(first, /npm test/);
  assert.doesNotMatch(first, /退出码 \d|DO_NOT_EXPORT/);
  const result = row({ type: 'GENERIC', exit_code: 3, content: 'RAW_OUTPUT' });
  fs.appendFileSync(ag, result.slice(0, -1));
  assert.deepEqual(invoke(codex), {});
  fs.appendFileSync(ag, '\n');
  assert.equal(reg.bridge.list()[0].status.codex.pending, 1);
  const second = invoke(codex).hookSpecificOutput.additionalContext;
  assert.match(second, /补回结果 npm test · 退出码 3/);
  assert.doesNotMatch(second, /正在排查|基础检查|form.ts|RAW_OUTPUT/);
  assert.deepEqual(invoke(codex), {});
});

test('单个 Codex 工具结果晚到仍能按调用 ID 匹配，跳过镜像、开发者消息与无关结果', t => {
  const { reg, c, a, cx, invoke, gravity } = setup(t);
  reg.bridge.connect(c, a);
  invoke(gravity);
  const event = (payload: object) => row({ type: 'response_item', payload });
  const start = (id: string, cmd: string) => event({ type: 'function_call', call_id: id, name: 'exec_command', arguments: JSON.stringify({ cmd }) });
  fs.appendFileSync(cx, row({ type: 'event_msg', payload: { type: 'task_started', turn_id: '48554231-aaaa-4000-8000-000000000000' } }) +
    start('x', 'LEAK') + row({ type: 'event_msg', payload: { type: 'task_complete' } }) + message('developer', 'LEAK') +
    start('t1', 'npm test') + start('t2', 'npm run build'));
  const text = invoke(gravity).injectSteps[0].systemMessage.systemMessage;
  assert.doesNotMatch(text, /LEAK/);
  fs.appendFileSync(cx, event({ type: 'function_call_output', call_id: 't2', output: 'exit code: 1\nENOENT' }) +
    event({ type: 'function_call_output', call_id: 'x', output: 'LEAK' }));
  const late = invoke(gravity).injectSteps[0].systemMessage.systemMessage;
  assert.match(late, /失败 补回结果 npm run build · 退出码 1 · ENOENT/);
  assert.doesNotMatch(late, /npm test|LEAK/);
  assert.deepEqual(invoke(gravity), {});
});

test('超过 16 MB 的增量保留最早操作，长批次优先写入、测试、失败和最新任务', t => {
  const { reg, c, a, ag, invoke, codex } = setup(t);
  reg.bridge.connect(c, a);
  invoke(codex);
  fs.appendFileSync(ag, row({ type: 'PLANNER_RESPONSE', tool_calls: [
    { name: 'edit_file', args: { Path: 'early.ts' } },
    { name: 'run_command', args: { CommandLine: 'npm test --token SENSITIVE' }, exit_code: 1 },
    { name: 'run_command', args: { CommandLine: 'npm run compile' }, exit_code: 2 },
    { name: 'update_steps', args: { steps: [{ title: '修复用例', status: 'in_progress' }] } },
  ] }));
  const filler = row({ type: 'SYSTEM_MESSAGE', content: '忽略'.repeat(90000) });
  for (let i = 0; i < 34; i++) fs.appendFileSync(ag, filler);
  fs.appendFileSync(ag, row({ type: 'PLANNER_RESPONSE', tool_calls:
    Array.from({ length: 180 }, (_, i) => ({ name: 'read_file', args: { Path: 'src/features/sample-' + i + '.ts' } })) }));
  const text = invoke(codex).hookSpecificOutput.additionalContext;
  for (const s of ['early.ts', 'npm test', '退出码 1', 'npm run compile', '退出码 2', '修复用例', 'sample-179.ts']) assert.ok(text.includes(s), text);
  assert.doesNotMatch(text, /SENSITIVE|忽略/);
  const summary = JSON.parse(text.split('\n').at(-1))[0].text;
  assert.ok(summary.length < 1540);
  assert.deepEqual(invoke(codex), {});
});

test('初次配对只取最近任务的工具摘要，下一次没有变化时不重复', t => {
  const { reg, c, a, invoke, gravity } = setup(t);
  const tool = (summary: string) => ({ name: 'read_file', kind: 'file_read' as const, summary });
  c.messages.unshift({ id: 'prev', role: 'assistant', text: '', toolCalls: [tool('old.ts')] });
  c.messages.push({ id: 'now', role: 'assistant', text: '', toolCalls: [tool('latest.ts')] });
  reg.bridge.connect(c, a);
  const first = invoke(gravity).injectSteps[0].systemMessage.systemMessage;
  assert.match(first, /latest.ts/);
  assert.doesNotMatch(first, /old.ts/);
  assert.deepEqual(invoke(gravity), {});
});

test('WorkBuddy 三端双向钩子互通：安全合并 settings.json、双向传递工具摘要与静默回执，移除后还原配置', async t => {
  const { home, reg, c, a, codex, gravity, invoke, read } = setup(t);
  const wbId = '6f621f95-5ce4-4a82-b445-265e9ac8d6ef';
  const wbFile = path.join(reg.paths.workbuddyProjectsDir, 'demo', wbId + '.jsonl');
  const wbSettings = path.join(reg.paths.workbuddyDir, 'settings.json');
  fs.mkdirSync(path.dirname(wbFile), { recursive: true });
  const existingSessionEnd = {
    hooks: [{ type: 'command', command: '/usr/bin/env node /tmp/tokentracker.cjs --source=workbuddy' }],
  };
  fs.writeFileSync(wbSettings, JSON.stringify({
    sandbox: { enabled: true },
    hooks: { SessionEnd: [existingSessionEnd] },
  }, null, 2));
  fs.writeFileSync(wbFile, [
    row({ id: 'u0', type: 'message', role: 'user', timestamp: Date.now() - 2000, cwd: home,
      content: [{ type: 'input_text', text: '<user_query>WorkBuddy 初始问题</user_query>' }] }),
    row({ id: 'a0', type: 'message', role: 'assistant', timestamp: Date.now() - 1000, cwd: home,
      providerData: { model: 'minimax-m4' },
      content: [{ type: 'output_text', text: 'WorkBuddy 初始回复' }] }),
  ].join(''));

  // Pair Codex <-> Antigravity first, then follow WorkBuddy, then upgrade in-place to 3-way hooks
  const [pair] = reg.bridge.connect(c, a);
  reg.refreshIndex();
  reg.followSource(pair.thread, 'workbuddy:' + wbId, true);
  const beforeMsgs = reg.getSession(pair.thread)!.messages.filter(m => m.nativeOrigin === 'workbuddy:' + wbId).length;
  assert.equal(beforeMsgs, 2);

  const [paired3] = reg.linkWorkBuddy(pair.id, 'workbuddy:' + wbId);
  assert.equal(paired3.workbuddy?.id, wbId);
  assert.ok(paired3.status.workbuddy?.pending && paired3.status.workbuddy.pending > 0);
  // In-place upgrade must not duplicate WorkBuddy messages
  const afterMsgs = reg.getSession(pair.thread)!.messages.filter(m => m.nativeOrigin === 'workbuddy:' + wbId).length;
  assert.equal(afterMsgs, 2);

  // ~/.workbuddy/settings.json preserves sandbox + SessionEnd and adds UserPromptSubmit + backup
  const cfg = read(wbSettings);
  assert.deepEqual(cfg.sandbox, { enabled: true });
  assert.deepEqual(cfg.hooks.SessionEnd, [existingSessionEnd]);
  assert.equal(cfg.hooks.UserPromptSubmit.length, 1);
  assert.ok(fs.existsSync(wbSettings + '.before-session-hub'));

  const wbCmd = cfg.hooks.UserPromptSubmit[0].hooks[0].command;
  const invokeWb = (event: object) =>
    JSON.parse(execSync(wbCmd, { cwd: home, input: JSON.stringify(event), encoding: 'utf8', timeout: 4000 }));
  const wbEvent = { hook_event_name: 'UserPromptSubmit', session_id: wbId, cwd: home, transcript_path: wbFile, prompt: '继续' };

  // Internal continuations must be ignored
  assert.deepEqual(invokeWb({ ...wbEvent, is_internal_continuation: true }), {});

  // First WorkBuddy turn receives BOTH Codex & Antigravity seeds cleanly
  const wbFirst = invokeWb(wbEvent);
  assert.equal(wbFirst.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
  const wbCtx = wbFirst.hookSpecificOutput.additionalContext;
  assert.match(wbCtx, /来自 Codex 与 Antigravity/);
  assert.match(wbCtx, /已完成界面/);
  assert.match(wbCtx, /登录已修好/);
  assert.doesNotMatch(wbCtx, /private/);
  // Second call without new peer messages is a no-op
  assert.deepEqual(invokeWb(wbEvent), {});

  // Simulate WorkBuddy writing the injected hook reminder + a new turn with tool calls
  const wbBatch = reg.bridge.list()[0].status.workbuddy!.batch!;
  fs.appendFileSync(wbFile, [
    row({
      id: 'u1', type: 'message', role: 'user', timestamp: Date.now(), cwd: home,
      content: [{
        type: 'input_text',
        text: `<system-reminder data-role="hook">${wbCtx}</system-reminder>\n<user_query>检查 WorkBuddy 单测</user_query>`,
      }],
    }),
    row({
      id: 'fc1', type: 'function_call', timestamp: Date.now() + 10, cwd: home,
      callId: 'wb_c1', name: 'Bash', arguments: JSON.stringify({ command: 'npm test' }),
    }),
    row({
      id: 'fcr1', type: 'function_call_result', timestamp: Date.now() + 20, cwd: home,
      callId: 'wb_c1', name: 'Bash', status: 'completed', output: { type: 'text', text: 'ok\nExit Code: 0' },
    }),
    row({
      id: 'a1', type: 'message', role: 'assistant', timestamp: Date.now() + 30, cwd: home,
      providerData: { model: 'deepseek-v4.1-flash' },
      content: [{ type: 'output_text', text: `WorkBuddy 验证通过 (${wbBatch})` }],
    }),
  ].join(''));

  // Receipt verification recognizes WorkBuddy hook recording & reply
  const wbStatus = reg.bridge.list()[0].status.workbuddy!;
  assert.equal(wbStatus.recorded, true);
  assert.equal(wbStatus.replied, true);

  // Both Codex and Antigravity receive WorkBuddy's turn & tool summary without looping hook context!
  const cxNext = invoke(codex).hookSpecificOutput.additionalContext;
  assert.match(cxNext, /WorkBuddy/);
  assert.match(cxNext, /检查 WorkBuddy 单测/);
  assert.match(cxNext, /npm test/);
  assert.match(cxNext, /WorkBuddy 验证通过/);
  assert.doesNotMatch(cxNext, /已完成界面/);

  const agNext = invoke(gravity).injectSteps[0].systemMessage.systemMessage;
  assert.match(agNext, /WorkBuddy/);
  assert.match(agNext, /检查 WorkBuddy 单测/);
  assert.match(agNext, /npm test/);

  // HistoryPanel serves all 3 agents in merged timeline
  const adapter = reg.getAdapter('antigravity')!;
  const origRead = adapter.readSession.bind(adapter);
  adapter.readSession = (...args) => ({ ...origRead(...args)!, workspacePath: home });
  const server = new HistoryPanel(reg, home);
  await server.start(0);
  t.after(() => server.close());
  const url = new URL(server.url(pair.id));
  const res = await fetch(url.origin + '/history', { headers: { 'X-Session-Link': url.hash.slice(1) } });
  const panelJson = await res.json() as { rows: Array<{ agent: string; text: string }> };
  assert.ok(panelJson.rows.some(r => r.agent === 'workbuddy' && r.text.includes('WorkBuddy 验证通过')));

  // Detach WorkBuddy cleanly removes only our UserPromptSubmit hook, keeping SessionEnd intact
  const [detached] = reg.unlinkWorkBuddy(pair.id);
  assert.equal(detached.workbuddy, undefined);
  const cfgAfter = read(wbSettings);
  assert.deepEqual(cfgAfter.sandbox, { enabled: true });
  assert.deepEqual(cfgAfter.hooks.SessionEnd, [existingSessionEnd]);
  assert.equal(cfgAfter.hooks.UserPromptSubmit, undefined);
  assert.deepEqual(invokeWb(wbEvent), {});
});
