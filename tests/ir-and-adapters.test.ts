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
