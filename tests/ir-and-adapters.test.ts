import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { SessionHubRegistry } from '../src/core/registry';
import { handleMcpRequest } from '../src/mcp/server';
import { buildHandoffPacket } from '../src/shared/handoff';

function createTempHome(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agent-session-hub-test-'));
}

test('Codex -> Canonical IR -> Claude Code & Antigravity round-trip', () => {
  const tmpHome = createTempHome();
  try {
    // 1. Seed a realistic Codex session JSONL
    const codexDir = path.join(tmpHome, '.codex', 'sessions', '2026', '12', '21');
    fs.mkdirSync(codexDir, { recursive: true });
    const codexId = '11111111-2222-3333-4444-555555555555';
    const codexFile = path.join(codexDir, `rollout-2026-12-21T10-00-00-${codexId}.jsonl`);
    const codexRows = [
      {
        ordinal: 0,
        timestamp: '2026-12-21T10:00:00.000Z',
        type: 'session_meta',
        payload: { id: codexId, cwd: '/Users/dev/my-app', git: { branch: 'feat/hub' } },
      },
      {
        ordinal: 1,
        timestamp: '2026-12-21T10:00:01.000Z',
        type: 'turn_context',
        payload: { model: 'gpt-5-codex', cwd: '/Users/dev/my-app' },
      },
      {
        ordinal: 2,
        timestamp: '2026-12-21T10:00:02.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: '帮我修复采购退货单的审批状态逻辑' }],
        },
      },
      {
        ordinal: 3,
        timestamp: '2026-12-21T10:00:05.000Z',
        type: 'response_item',
        payload: {
          type: 'function_call',
          name: 'edit_file',
          arguments: JSON.stringify({ path: '/Users/dev/my-app/ReturnService.java' }),
        },
      },
      {
        ordinal: 4,
        timestamp: '2026-12-21T10:00:06.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: '已经把正式退货单默认状态改为待审批。' }],
        },
      },
    ];
    fs.writeFileSync(codexFile, codexRows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf-8');

    // 2. Seed a realistic Antigravity transcript.jsonl
    const agId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const agLogDir = path.join(tmpHome, '.gemini', 'antigravity', 'brain', agId, '.system_generated', 'logs');
    fs.mkdirSync(agLogDir, { recursive: true });
    const agFile = path.join(agLogDir, 'transcript.jsonl');
    const agRows = [
      {
        step_index: 0,
        type: 'USER_INPUT',
        created_at: '2026-12-21T11:00:00.000Z',
        content: '<USER_REQUEST>\n实现跨 Agent 会话互通中间层\n</USER_REQUEST>\n<ADDITIONAL_METADATA>meta</ADDITIONAL_METADATA>',
      },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-21T11:00:04.000Z',
        model: 'gemini-pro',
        content: '我们采用 Canonical IR 中间层架构来实现。',
        tool_calls: [{ name: 'write_file', args: { Path: '/Users/dev/IdeaProjects/hub/ir.ts' } }],
      },
    ];
    fs.writeFileSync(agFile, agRows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf-8');

    // 3. Index via Registry (Reader -> Canonical IR)
    const registry = new SessionHubRegistry(tmpHome);
    const overview = registry.getOverview('/fake/mcp.js', true);
    assert.equal(overview.sessions.length, 2);

    const codexSession = registry.getSession(`codex:${codexId}`);
    assert.ok(codexSession);
    assert.equal(codexSession.irVersion, '1.0');
    assert.equal(codexSession.title, '帮我修复采购退货单的审批状态逻辑');
    assert.equal(codexSession.workspacePath, '/Users/dev/my-app');
    assert.equal(codexSession.gitBranch, 'feat/hub');
    assert.equal(codexSession.model, 'gpt-5-codex');
    assert.deepEqual(codexSession.filesTouched, ['/Users/dev/my-app/ReturnService.java']);

    const agSession = registry.getSession(`antigravity:${agId}`);
    assert.ok(agSession);
    assert.equal(agSession.title, '实现跨 Agent 会话互通中间层');
    assert.equal(agSession.workspacePath, '/Users/dev/IdeaProjects/hub');

    // 4. Writer: Antigravity IR -> Native Codex rollout JSONL -> Re-read via Codex Reader!
    const toCodex = registry.continueInAgent(`antigravity:${agId}`, {
      targetAgent: 'codex',
      autoLaunch: false,
      extraInstruction: '请继续完善单测',
    });
    assert.equal(toCodex.success, true);
    assert.equal(toCodex.mode, 'native-session');
    assert.ok(toCodex.createdSessionPath && fs.existsSync(toCodex.createdSessionPath));
    assert.ok(fs.existsSync(toCodex.irArchivePath));
    assert.ok(fs.existsSync(toCodex.markdownArchivePath));

    registry.refreshIndex();
    const reReadCodex = registry.getSession(`codex:${toCodex.createdSessionId}`);
    assert.ok(reReadCodex);
    assert.ok(reReadCodex.messages.some((m) => m.text.includes('实现跨 Agent 会话互通中间层')));

    // 5. Writer: Codex IR -> Native Claude Code JSONL -> Re-read via Claude Reader!
    const toClaude = registry.continueInAgent(`codex:${codexId}`, {
      targetAgent: 'claude-code',
      autoLaunch: false,
    });
    assert.equal(toClaude.success, true);
    assert.ok(toClaude.createdSessionPath && fs.existsSync(toClaude.createdSessionPath));
    registry.refreshIndex();
    const reReadClaude = registry.getSession(`claude-code:${toClaude.createdSessionId}`);
    assert.ok(reReadClaude);
    assert.ok(reReadClaude.messages.some((m) => m.text.includes('帮我修复采购退货单的审批状态逻辑')));

    // 6. Writer: Codex IR -> Antigravity Handoff Packet
    const toAg = registry.continueInAgent(`codex:${codexId}`, {
      targetAgent: 'antigravity',
      autoLaunch: false,
    });
    assert.equal(toAg.success, true);
    assert.ok(toAg.handoffPrompt.includes('跨 Agent 会话接力'));
    assert.ok(toAg.handoffPrompt.includes('ReturnService.java'));

    // 7. Universal MCP Server JSON-RPC 2.0 test
    const listResp = handleMcpRequest(registry, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'search_sessions', arguments: { query: '退货单' } },
    }) as { result: { content: Array<{ text: string }> } };
    assert.ok(listResp.result.content[0].text.includes(codexId));

    const handoffResp = handleMcpRequest(registry, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'get_session_handoff', arguments: { uid: `codex:${codexId}` } },
    }) as { result: { content: Array<{ text: string }> } };
    assert.ok(handoffResp.result.content[0].text.includes('帮我修复采购退货单的审批状态逻辑'));

    const packet = buildHandoffPacket(codexSession, '/tmp/archive.md');
    assert.ok(packet.fullMarkdown.includes('Hub UID'));
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('Codex filters guardian_review subagents and merges multi-window rollouts with same session id', () => {
  const tmpHome = createTempHome();
  try {
    const codexDir = path.join(tmpHome, '.codex', 'sessions', '2026', '12', '21');
    fs.mkdirSync(codexDir, { recursive: true });
    const sharedId = '99999999-aaaa-bbbb-cccc-dddddddddddd';

    // Window 1 of user thread
    fs.writeFileSync(
      path.join(codexDir, `rollout-2026-12-20T10-00-00-${sharedId}.jsonl`),
      [
        { type: 'session_meta', timestamp: '2026-12-20T10:00:00Z', payload: { id: sharedId, thread_source: 'user', cwd: '/proj/a' } },
        { type: 'response_item', timestamp: '2026-12-20T10:00:01Z', payload: { id: 'm1', type: 'message', role: 'user', content: [{ type: 'input_text', text: '第一轮问题' }] } },
      ].map((r) => JSON.stringify(r)).join('\n') + '\n',
      'utf-8'
    );

    // Window 2 of SAME user thread
    fs.writeFileSync(
      path.join(codexDir, `rollout-2026-12-21T10-00-00-${sharedId}_win2.jsonl`),
      [
        { type: 'session_meta', timestamp: '2026-12-21T10:00:00Z', payload: { id: sharedId, thread_source: 'user', cwd: '/proj/a' } },
        { type: 'response_item', timestamp: '2026-12-21T10:00:01Z', payload: { id: 'm2', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '第二窗口回复' }] } },
      ].map((r) => JSON.stringify(r)).join('\n') + '\n',
      'utf-8'
    );

    // Internal guardian_review subagent thread (MUST be ignored!)
    fs.writeFileSync(
      path.join(codexDir, 'rollout-2026-12-21T10-01-00-subagent.jsonl'),
      [
        {
          type: 'session_meta',
          timestamp: '2026-12-21T10:01:00Z',
          payload: { id: 'sub-1', parent_thread_id: sharedId, thread_source: 'guardian_review', source: { subagent: { other: 'guardian' } } },
        },
        { type: 'response_item', timestamp: '2026-12-21T10:01:01Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'The following is the Codex agent history...' }] } },
      ].map((r) => JSON.stringify(r)).join('\n') + '\n',
      'utf-8'
    );

    const registry = new SessionHubRegistry(tmpHome);
    const list = registry.refreshIndex();
    assert.equal(list.length, 1);
    assert.equal(list[0].uid, `codex:${sharedId}`);
    const full = registry.getSession(`codex:${sharedId}`);
    assert.ok(full);
    assert.equal(full.messages.length, 2);
    assert.equal(full.messages[0].text, '第一轮问题');
    assert.equal(full.messages[1].text, '第二窗口回复');
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('Codex and Antigravity compute accurate cumulative token totals and cache hit rates', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ash-tok-'));
  try {
    const codexDir = path.join(tmpHome, '.codex', 'sessions', '2026', '12', '25');
    fs.mkdirSync(codexDir, { recursive: true });
    const cxId = '11111111-2222-3333-4444-555555555555';
    fs.writeFileSync(
      path.join(codexDir, `rollout-2026-12-25T10-00-00-${cxId}.jsonl`),
      [
        { type: 'session_meta', timestamp: '2026-12-25T10:00:00Z', payload: { id: cxId, thread_source: 'user', cwd: tmpHome } },
        { type: 'response_item', timestamp: '2026-12-25T10:00:01Z', payload: { id: 'u1', type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Hi' }] } },
        { type: 'token_usage_record', timestamp: '2026-12-25T10:00:02Z', payload: {
          usage: { input_tokens: 10000, cached_input_tokens: 9000, output_tokens: 500, reasoning_output_tokens: 100, total_tokens: 10500 },
          thread_token_usage: { input_tokens: 20000, cached_input_tokens: 18000, output_tokens: 1000, reasoning_output_tokens: 200, total_tokens: 21000 },
        } },
        { type: 'event_msg', timestamp: '2026-12-25T10:00:03Z', payload: { type: 'token_count', info: {
          last_token_usage: { total_tokens: 10500 },
          model_context_window: 258400,
        } } },
        { type: 'response_item', timestamp: '2026-12-25T10:00:04Z', payload: { id: 'a1', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Done' }] } },
      ].map(r => JSON.stringify(r)).join('\n') + '\n',
      'utf-8'
    );

    const agId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const agDir = path.join(tmpHome, '.gemini', 'antigravity', 'brain', agId, '.system_generated', 'logs');
    fs.mkdirSync(agDir, { recursive: true });
    fs.writeFileSync(
      path.join(agDir, 'transcript.jsonl'),
      [
        { type: 'USER_INPUT', step_index: 0, created_at: '2026-12-25T10:01:00Z', content: 'Hello' },
        { type: 'PLANNER_RESPONSE', step_index: 1, created_at: '2026-12-25T10:01:02Z', content: 'Reply 1', input_tokens: 1000, cache_read_tokens: 9000, output_tokens: 200 },
        { type: 'PLANNER_RESPONSE', step_index: 2, created_at: '2026-12-25T10:01:05Z', content: 'Reply 2', input_tokens: 500, cache_read_tokens: 9500, output_tokens: 300 },
      ].map(r => JSON.stringify(r)).join('\n') + '\n',
      'utf-8'
    );

    const reg = new SessionHubRegistry(tmpHome);
    reg.refreshIndex();
    const cx = reg.getSession(`codex:${cxId}`)!;
    assert.equal(cx.tokenStats?.inputTokens, 20000);
    assert.equal(cx.tokenStats?.cachedInputTokens, 18000);
    assert.equal(cx.tokenStats?.outputTokens, 1000);
    assert.equal(cx.tokenStats?.reasoningTokens, 200);
    assert.equal(cx.tokenStats?.totalTokens, 21000);
    assert.equal(cx.tokenStats?.contextWindow, 258400);

    const ag = reg.getSession(`antigravity:${agId}`)!;
    assert.equal(ag.tokenStats?.inputTokens, 20000);
    assert.equal(ag.tokenStats?.cachedInputTokens, 18500);
    assert.equal(ag.tokenStats?.outputTokens, 500);
    assert.equal(ag.tokenStats?.totalTokens, 20500);
    assert.equal(ag.tokenStats?.requests, 2);
    assert.equal(ag.tokenStats?.lastContextTokens, 10000);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('syncNative skips re-parsing when unchanged and streams live progress then final reply on append', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ash-live-'));
  try {
    const agId = 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff';
    const agDir = path.join(tmpHome, '.gemini', 'antigravity', 'brain', agId, '.system_generated', 'logs');
    fs.mkdirSync(agDir, { recursive: true });
    const logFile = path.join(agDir, 'transcript.jsonl');
    const nowIso = new Date().toISOString();
    fs.writeFileSync(
      logFile,
      [
        { type: 'USER_INPUT', step_index: 0, created_at: nowIso, content: '帮我重新打包' },
        { type: 'PLANNER_RESPONSE', step_index: 1, created_at: nowIso, content: '', tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test' } }] },
      ].map(r => JSON.stringify(r)).join('\n') + '\n',
      'utf-8'
    );

    const reg = new SessionHubRegistry(tmpHome);
    reg.refreshIndex();
    const first = reg.syncNative(`antigravity:${agId}`)!;
    assert.equal(first.changed, true);
    assert.equal(first.session?.messages.length, 2);
    assert.equal(first.live?.agent, 'antigravity');
    assert.equal(first.live?.pending, 1);

    const unchanged = reg.syncNative(`antigravity:${agId}`, first.stamp)!;
    assert.equal(unchanged.changed, false);
    assert.equal(unchanged.session, undefined);

    fs.appendFileSync(
      logFile,
      [
        { type: 'GENERIC', step_index: 2, created_at: new Date().toISOString(), status: 'DONE', content: 'ok' },
        { type: 'PLANNER_RESPONSE', step_index: 3, created_at: new Date().toISOString(), content: '打包已完成，请查看结果。' },
      ].map(r => JSON.stringify(r)).join('\n') + '\n',
      'utf-8'
    );
    const second = reg.syncNative(`antigravity:${agId}`, first.stamp)!;
    assert.equal(second.changed, true);
    assert.equal(second.session?.messages.at(-1)?.text, '打包已完成，请查看结果。');
    assert.equal(second.live, undefined);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
