import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import test, { type TestContext } from 'node:test';
import { SessionHubRegistry } from '../src/core/registry';
import { buildHandoffPrompt } from '../src/shared/handoff';
import { handleMcpRequest } from '../src/mcp/server';

const id = '11111111-1111-1111-1111-111111111111';
const uid = 'codex:' + id;
const item = (payload: object) => ({ type: 'response_item', payload });
const msg = (role: string, text: string) => item({ type: 'message', role, content: [{ text }] });
const meta = { type: 'session_meta', payload: { id, cwd: '/example' } };
const png = 'data:image/png;base64,YWJj';

function fixture(t: TestContext, rows: object[]) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ash-smart-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const registry = new SessionHubRegistry(home);
  fs.mkdirSync(registry.paths.codexSessionsDir, { recursive: true });
  fs.writeFileSync(path.join(registry.paths.codexSessionsDir, '02.jsonl'),
    [meta, ...rows].map(r => JSON.stringify(r)).join('\n'));
  return registry;
}

// Small Zstandard frame containing a single raw block, also valid on Electron
// versions without zlib.zstdCompressSync.
function frame(text: string) {
  const data = Buffer.from(text);
  const header = Buffer.alloc(12);
  header.set([0x28, 0xb5, 0x2f, 0xfd, 0xa0]);
  header.writeUInt32LE(data.length, 5);
  header.writeUIntLE(data.length * 8 + 1, 9, 3);
  return Buffer.concat([header, data]);
}

test('async progress keeps its original position and timestamp through compaction', t => {
  const timestamp = '2026-12-22T01:35:09.838Z';
  const call = { type: 'function_call', id: 'fc_1', name: 'send_message_to_user_async',
    status: 'completed', arguments: JSON.stringify({ message: '验证中' }) };
  const registry = fixture(t, [
    msg('user', '检查'),
    { ...item(call), timestamp },
    item({ ...call, id: 'fc_2', name: 'other_tool', arguments: '{"message":"工具参数"}' }),
    msg('assistant', '已完成'),
    { type: 'compacted', payload: { retained_context: {
      assistant_messages: [{ message_id: 'fc_1', text: '验证中', order: 1 }],
    } } },
    msg('user', '继续'),
  ]);
  const rows = registry.getSession(uid)!.messages;
  assert.deepEqual(rows.map(m => m.text), ['检查', '验证中', '已完成', '继续']);
  assert.equal(rows[1].timestamp, timestamp);
  assert.equal(rows[1].phase, 'commentary');
});

test('smart default recovers compressed and retained history, preserves images and last request usage', t => {
  const registry = fixture(t, [
    { type: 'compacted', payload: {
      message: '',
      retained_context: {
        user_messages: [{ text: '必须兼容早期客户端', order: 2, message_id: 'u2' }],
        assistant_messages: [{ text: '采用双写，待确认回滚方案', order: 3, message_id: 'a2' }],
      },
      replacement_history: [
        { type: 'message', id: 'u2', role: 'user', content: [{ text: '必须兼容早期客户端' }] },
        { type: 'message', id: 'img', role: 'user', content: [{ type: 'input_image', image_url: png }] },
        { type: 'compaction', encrypted_content: 'NEVER_TRANSFER' },
      ],
    } },
    item({ type: 'custom_tool_call', name: 'exec', input: 'await tools.apply_patch("*** Update File: src/a.ts\\n")', call_id: 'p' }),
    item({ type: 'custom_tool_call_output', call_id: 'p', output: [{ type: 'input_text', text: 'patch applied' }] }),
    ...Array.from({ length: 50 }, (_, i) => msg('assistant', '正在检查 ' + i)),
    msg('user', '以新方案继续修复'),
    { type: 'event_msg', payload: { type: 'token_count', info: {
      last_token_usage: { total_tokens: 215270 }, total_token_usage: { total_tokens: 99999999 }, model_context_window: 258400,
    } } },
    { type: 'event_msg', payload: { type: 'token_count', info: null } },
  ]);
  fs.writeFileSync(path.join(registry.paths.codexSessionsDir, '01.jsonl.zst'),
    frame([meta, msg('user', '禁止删除旧接口'), msg('assistant', '已经部署到测试环境')].map(r => JSON.stringify(r)).join('\n')));
  const session = registry.getSession(uid)!;
  assert.equal(session.metadata.rolloutFileCount, 2);
  assert.equal(session.sourceUsage?.tokens, 215270);
  assert.equal(session.activeContext.messages[0].toolCalls?.[0].resultPreview, 'patch applied');
  assert.equal(session.activeContext.compactionSummary, undefined);
  assert.deepEqual(session.filesTouched, ['src/a.ts']);
  const saved = registry.store.saveHandoffArtifacts(session);
  const prompt = saved.handoffPrompt;
  for (const expected of ['智能接力', '禁止删除旧接口', '采用双写，待确认回滚方案', 'src/a.ts', 'patch applied', '以新方案继续修复', 'msg-5-1.png']) {
    assert.ok(prompt.includes(expected), expected);
  }
  assert.equal(prompt.split('必须兼容早期客户端').length, 2);
  assert.doesNotMatch(prompt, /NEVER_TRANSFER|data:image|99999999/);
  assert.equal(fs.readFileSync(path.join(saved.markdownPath + '.files', 'msg-5-1.png'), 'utf8'), 'abc');
  const recent = buildHandoffPrompt(session, '/test', { transferMode: 'recent-turns', recentTurns: 2 });
  assert.equal(recent.turns.length, 4);
  assert.doesNotMatch(recent.prompt, /双写/);
  const light = buildHandoffPrompt(session, '/test', { transferMode: 'active-context' });
  assert.doesNotMatch(light.prompt, /patch applied/);
});

test('tool details are paired by id, latest retry wins, high fidelity can be read in parts', t => {
  const log = 'a'.repeat(50000) + 'MIDDLE_MARKER' + 'b'.repeat(50000);
  const registry = fixture(t, [
    msg('user', '处理测试失败'),
    ...['old', 'new'].map(call_id => item({ type: 'function_call', name: 'shell', call_id, arguments: '{"cmd":"npm test src/main.ts"}' })),
    item({ type: 'function_call_output', call_id: 'new', output: 'TOKEN=abcdef ' + log + '\nAll tests passed' }),
    item({ type: 'function_call_output', call_id: 'old', output: 'Previous test failed' }),
    msg('assistant', '已完成修复'),
  ]);
  const session = registry.getSession(uid)!;
  const smart = buildHandoffPrompt(session, '/test');
  assert.match(smart.prompt, /All tests passed/);
  assert.doesNotMatch(smart.prompt, /Previous test failed|abcdef|MIDDLE_MARKER/);
  assert.ok(session.filesTouched.includes('src/main.ts'));
  const full = registry.store.saveHandoffArtifacts(session, { transferMode: 'full-history' });
  const dir = full.markdownPath + '.files';
  const files = fs.readdirSync(dir).filter(f => f.startsWith('part-')).sort();
  assert.ok(files.length >= 3);
  const parts = files.map(f => fs.readFileSync(path.join(dir, f), 'utf8'));
  assert.ok(parts.every(part => part.length <= 48000));
  assert.ok(parts.join('').includes(log));
  assert.doesNotMatch(parts.join(''), /abcdef/);
  assert.match(full.handoffPrompt, /index.md/);
  assert.ok(fs.existsSync(path.join(dir, 'index.md')));
});

test('large sessions keep constraints, long-term decisions and most recent request in native and MCP transfers', t => {
  const registry = fixture(t, [
    msg('user', '初始目标'),
    msg('user', '前文。'.repeat(500) + '必须保留同步入口。' + '后文。'.repeat(500)),
    msg('assistant', '决定保留兼容层，下一步处理重试'),
    ...Array.from({ length: 90 }, (_, i) => msg('assistant', String(i) + '普通进展'.repeat(100))),
    msg('user', '这轮只跑验证'),
    ...Array.from({ length: 50 }, (_, i) => msg('assistant', '校验中 ' + i)),
  ]);
  for (const targetAgent of ['claude-code', 'codex', 'antigravity'] as const) {
    const result = registry.continueInAgent(uid, { targetAgent, autoLaunch: false, extraInstruction: '请给出结论' });
    const text = result.createdSessionPath ? fs.readFileSync(result.createdSessionPath, 'utf8') : result.handoffPrompt;
    for (const expected of ['智能接力', '必须保留同步入口', '决定保留兼容层', '这轮只跑验证', '请给出结论']) {
      assert.ok(text.includes(expected), expected);
    }
    assert.ok(result.handoffPrompt.length < 50000);
  }
  const response = handleMcpRequest(registry, {
    jsonrpc: '2.0', method: 'tools/call', params: { name: 'get_session_handoff', arguments: { uid } },
  }) as { result: { content: Array<{ text: string }> } };
  assert.match(response.result.content[0].text, /智能接力/);
});

test('other readers carry verification output into the default handoff', t => {
  const registry = fixture(t, []);
  const dir = path.join(registry.paths.claudeProjectsDir, '-example');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'test.jsonl'), [
    { type: 'user', message: { content: [{ type: 'text', text: '跑测试' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'YWJj' } }] } },
    { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', id: 'run', input: { command: 'npm test' } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'run', content: [{ type: 'text', text: '3 tests passed' }] }] } },
  ].map(r => JSON.stringify(r)).join('\n'));
  const ag = path.join(registry.paths.antigravityBrainDir, 'test', '.system_generated', 'logs');
  fs.mkdirSync(ag, { recursive: true });
  fs.writeFileSync(path.join(ag, 'transcript.jsonl'), [
    { type: 'USER_INPUT', content: '跑测试' },
    { type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', id: 'run', args: { CommandLine: 'npm test' } }] },
    { type: 'TOOL_RESPONSE', tool_call_id: 'run', content: '3 tests passed' },
  ].map(r => JSON.stringify(r)).join('\n'));
  const gemini = path.join(registry.paths.geminiCliTmpDir, 'example', 'chats');
  fs.mkdirSync(gemini, { recursive: true });
  fs.writeFileSync(path.join(gemini, 'test.json'), JSON.stringify({
    messages: [{ type: 'user', content: [{ text: '跑测试' }] }, {
      type: 'gemini', toolCalls: [{ name: 'run_shell_command', args: { command: 'npm test' }, result: '3 tests passed' }],
    }],
  }));
  registry.refreshIndex();
  for (const agent of ['claude-code', 'gemini-cli', 'antigravity']) {
    const session = registry.getSession(agent + ':test')!;
    const { prompt } = buildHandoffPrompt(session, 'archive.md');
    assert.match(prompt, /3 tests passed/);
    assert.match(prompt, /跑测试/);
    if (agent === 'claude-code') assert.match(prompt, /msg-1-1.png/);
  }
});
