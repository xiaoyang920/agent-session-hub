import test from 'node:test';
import assert from 'node:assert/strict';
import { activityTitle, displayPage, focusText, readPlan } from '../src/renderer/chat-display';
import type { CanonicalMessage, CanonicalToolCall } from '../src/shared/ir';

const read: CanonicalToolCall = { name: 'read_file', kind: 'file_read', summary: 'a.ts' };
const run: CanonicalToolCall = { name: 'run_command', kind: 'shell_run', summary: 'npm test', resultPreview: 'failed' };
const edit: CanonicalToolCall = { name: 'edit_file', kind: 'file_write', summary: 'b.ts' };
const steps = (status: string): CanonicalToolCall => ({
  name: 'update_steps', kind: 'other', summary: 'update_steps(steps)',
  args: { steps: JSON.stringify([{ title: '更新布局', status }]) },
});
function reply(id: string, text = '', ...toolCalls: CanonicalToolCall[]): CanonicalMessage {
  return { id, role: 'assistant', authorAgent: 'antigravity', text, toolCalls };
}

test('planner text precedes its actions, adjacent actions collapse without losing detail or changing history', () => {
  const messages = [
    reply('a', '', read, read), reply('b', '', run), reply('c', '开始修改', steps('in_progress'), run, edit),
    reply('d', '', edit), reply('e', '开始验证', steps('done'), run), reply('f', '结果'),
  ];
  const snapshot = structuredClone(messages);
  const { turns } = displayPage(messages, 30, true);
  assert.equal(turns.length, 1);
  const blocks = turns[0].blocks;
  assert.deepEqual(blocks.map(b => b.type === 'message' ? b.message.text : activityTitle(b.tools)),
    ['查看文件、运行命令', '开始修改', '运行命令、编辑文件', '开始验证', '运行命令', '结果']);
  assert.deepEqual(blocks.flatMap(b => b.type === 'activity' ? b.tools : []), messages.flatMap(m => m.toolCalls!));
  assert.deepEqual(blocks.flatMap(b => b.type === 'activity' ? b.plan ?? [] : []), [{ title: '更新布局', status: 'done' }]);
  assert.deepEqual(messages, snapshot);
});

test('boundaries preserve authors, sessions, models, user turns and independent answers', () => {
  const a = { ...reply('a', '', read), nativeOrigin: 'a', model: 'one' };
  for (const boundary of [{ authorAgent: 'codex' as const }, { nativeOrigin: 'b' }, { model: 'two' },
    { mirrored: true }, { role: 'user' as const }]) {
    assert.equal(displayPage([a, { ...a, id: 'b', ...boundary }], 30, true).turns.length, 2);
  }
  assert.equal(displayPage([reply('a', '回答一'), reply('b', '回答二')], 30, false).turns.length, 2);
});

test('native Codex commentary and final answer stay together when the page starts mid-turn', () => {
  const messages: CanonicalMessage[] = [
    { id: 'q', text: '问题', role: 'user' },
    { id: 'a', text: '进度', role: 'assistant', phase: 'commentary' },
    { id: 'b', text: '', role: 'assistant', toolCalls: [run] },
    { id: 'c', text: '结果', role: 'assistant', phase: 'final_answer', model: 'demo' },
  ];
  const { turns, hiddenEarlierCount } = displayPage(messages, 1, false);
  assert.equal(hiddenEarlierCount, 1);
  assert.equal(turns.length, 1);
  assert.equal(turns[0].model, 'demo');
  assert.deepEqual(turns[0].blocks.map(b => b.type === 'message' ? b.progress : 'tools'), [true, 'tools', false]);
});

test('plans support both native formats, redact secrets and tolerate malformed data', () => {
  assert.deepEqual(readPlan({ ...read, name: 'update_plan', args: { plan: [{ step: 'password=abc', status: 'completed' }] } }),
    [{ title: 'password=[已隐藏]', status: 'done' }]);
  assert.equal(readPlan({ ...steps('done'), args: { steps: 'invalid' } }), undefined);
  assert.deepEqual(readPlan(steps('pending'))?.[0].status, 'pending');
  assert.deepEqual(readPlan(steps('failed'))?.[0].status, 'failed');
  assert.deepEqual(readPlan(steps('skipped'))?.[0].status, 'skipped');
  assert.deepEqual(readPlan(steps('other_state'))?.[0].status, 'unknown');
  assert.equal(focusText({ ...read, name: 'update_focus', args: { focus: '测试 token=abc' } }), '测试 token=[已隐藏]');
});

test('failed CLI run keeps its tools before its trace and reply', () => {
  const m = reply('run', '中间结果', run);
  m.run = { agent: 'codex', status: 'failed', error: '已超限', id: 'run', trace: 'trace.jsonl', writes: [], tools: 1 };
  const { turns } = displayPage([m], 30, true);
  const [a,b] = turns[0].blocks;
  assert.equal(a.type, 'activity');
  assert.ok(b.type === 'message' && !b.progress && b.message.run?.trace === 'trace.jsonl');
});

test('interleaved native tasks replace only their own plan until a new turn begins', () => {
  const ag = (id: string, status: string) => ({ ...reply(id, '', steps(status)), nativeOrigin: 'antigravity:a' });
  const messages: CanonicalMessage[] = [
    ag('1', 'pending'),
    { id: 'q', role: 'user', text: '另一项任务', nativeOrigin: 'codex:b' },
    { ...reply('2', '', steps('pending')), authorAgent: 'codex', nativeOrigin: 'codex:b' },
    ag('3', 'done'),
    { ...reply('4', '完成'), nativeOrigin: 'antigravity:a' },
    { id: 'q2', role: 'user', text: '新任务', nativeOrigin: 'antigravity:a' },
    ag('5', 'in_progress'),
  ];
  const { turns } = displayPage(messages, 30, true);
  const plans = turns.flatMap(t => t.blocks.flatMap(b => b.type === 'activity' && b.plan ? [[t.first.id, b.plan[0].status]] : []));
  assert.deepEqual(plans, [['2', 'pending'], ['3', 'done'], ['5', 'in_progress']]);
});

test('按原生操作计数，不把外层 exec 或计划更新重复计算为命令', () => {
  const tool: CanonicalToolCall = { ...run, name: 'exec', actions: [
    {kind:'file_read',summary:'cat a.ts'}, {kind:'search',summary:'rg foo'}, {kind:'search',summary:'rg bar'},
    {kind:'shell_run',summary:'npm test'}, {kind:'file_write',summary:'a.ts'},
  ] };
  assert.equal(activityTitle([tool, steps('done')]), '读取文件 1 次 · 搜索 2 次 · 运行 1 条命令 · 编辑文件 1 次');
});
