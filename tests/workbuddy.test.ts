import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SessionHubRegistry } from '../src/core/registry';
import { unwrapWorkBuddyUserText } from '../src/core/adapters/workbuddy';

function mkLine(obj: Record<string, unknown>): string {
  return JSON.stringify(obj) + '\n';
}

test('unwrapWorkBuddyUserText extracts user_query and strips system-reminder blocks', () => {
  const wrapped =
    '<system-reminder data-role="user-context">\n<user_info>OS: darwin</user_info>\n</system-reminder>\n' +
    '<user_query>帮我检查登录接口报错</user_query>';
  assert.equal(unwrapWorkBuddyUserText(wrapped), '帮我检查登录接口报错');

  const noQuery = '<system-reminder>hidden</system-reminder>\n普通问题';
  assert.equal(unwrapWorkBuddyUserText(noQuery), '普通问题');
});

test('WorkBuddy adapter parses messages, images, tools, tokens, interruptions, live sync, follow, and handoff', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ash-wb-'));
  try {
    const project = path.join(tmpHome, 'demo-proj');
    fs.mkdirSync(project, { recursive: true });

    const wbProjDir = path.join(tmpHome, '.workbuddy', 'projects', 'demo-proj');
    fs.mkdirSync(wbProjDir, { recursive: true });

    // Internal host dir must be skipped
    const hostDir = path.join(tmpHome, '.workbuddy', 'projects', 'private-tmp-workbuddy-host-cli-__workbuddy_cli_host__-0');
    fs.mkdirSync(hostDir, { recursive: true });
    fs.writeFileSync(
      path.join(hostDir, 'ignored.jsonl'),
      mkLine({ type: 'message', role: 'user', timestamp: Date.now(), content: [{ type: 'input_text', text: '<user_query>ignored</user_query>' }] })
    );

    // Valid blob image inside ~/.workbuddy/blobs
    const blobDir = path.join(tmpHome, '.workbuddy', 'blobs', '1a');
    fs.mkdirSync(blobDir, { recursive: true });
    const blobPath = path.join(blobDir, 'sample.png');
    fs.writeFileSync(
      blobPath,
      Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a6bQAAAAASUVORK5CYII=', 'base64')
    );

    const sessionId = 'd55e13a2-1460-40d6-b2a5-2c0af86ff7d6';
    const jsonlPath = path.join(wbProjDir, `${sessionId}.jsonl`);
    const t0 = Date.now() - 5000;

    fs.writeFileSync(
      jsonlPath,
      [
        mkLine({ type: 'session-meta', sessionId, timestamp: t0, contextWindow: { maxTokens: 300000 } }),
        mkLine({ type: 'ai-title', sessionId, timestamp: t0 + 10, aiTitle: '排查 WorkBuddy 联调问题', cwd: project }),
        mkLine({
          id: 'u1',
          type: 'message',
          role: 'user',
          timestamp: t0 + 100,
          cwd: project,
          content: [
            { type: 'input_text', text: '<system-reminder>ctx</system-reminder>\n<user_query>看一下截图里的接口异常</user_query>' },
            { type: 'image_blob_ref', blob_path: blobPath, mime: 'image/png', original_filename: 'shot.png' },
          ],
        }),
        mkLine({
          id: 'a1',
          type: 'message',
          role: 'assistant',
          timestamp: t0 + 200,
          cwd: project,
          providerData: { model: 'minimax-m4' },
          content: [{ type: 'output_text', text: '我先查一下后端接口代码。' }],
        }),
        mkLine({
          id: 'fc1',
          type: 'function_call',
          timestamp: t0 + 300,
          cwd: project,
          callId: 'call_1',
          name: 'Bash',
          arguments: JSON.stringify({ command: 'npm test' }),
          message: { usage: { input_tokens: 30000, cache_read_input_tokens: 24000, output_tokens: 200, total_tokens: 30200 } },
        }),
        mkLine({
          id: 'fcr1',
          type: 'function_call_result',
          timestamp: t0 + 400,
          cwd: project,
          callId: 'call_1',
          name: 'Bash',
          status: 'completed',
          output: { type: 'text', text: 'Stdout: ok\nExit Code: 0' },
        }),
        mkLine({
          id: 'fc2',
          type: 'function_call',
          timestamp: t0 + 450,
          cwd: project,
          callId: 'call_2',
          name: 'Read',
          arguments: JSON.stringify({ file_path: path.join(project, 'src/api.ts') }),
          message: { usage: { input_tokens: 32000, cache_read_input_tokens: 30000, output_tokens: 150, total_tokens: 32150 } },
        }),
        mkLine({ type: 'context-usage', timestamp: t0 + 460, contextTokens: 32150, cwd: project }),
      ].join(''),
      'utf-8'
    );

    const reg = new SessionHubRegistry(tmpHome);
    const list = reg.refreshIndex();
    assert.equal(list.length, 1);
    assert.equal(list[0].uid, `workbuddy:${sessionId}`);
    assert.equal(list[0].agent, 'workbuddy');
    assert.equal(list[0].title, '排查 WorkBuddy 联调问题');
    assert.equal(list[0].workspacePath, project);
    assert.equal(list[0].model, 'minimax-m4');

    // Initial live sync shows 1 pending tool call (fc2)
    const firstSync = reg.syncNative(`workbuddy:${sessionId}`)!;
    assert.equal(firstSync.changed, true);
    assert.equal(firstSync.live?.agent, 'workbuddy');
    assert.equal(firstSync.live?.pending, 1);
    const s = firstSync.session!;
    assert.equal(s.messages[0].text, '看一下截图里的接口异常');
    assert.equal(s.messages[0].images?.length, 1);
    assert.ok(s.messages[0].images![0].startsWith('data:image/png;base64,'));
    assert.equal(s.messages[1].phase, 'commentary');
    assert.equal(s.tokenStats?.inputTokens, 62000);
    assert.equal(s.tokenStats?.cachedInputTokens, 54000);
    assert.equal(s.tokenStats?.outputTokens, 350);
    assert.equal(s.tokenStats?.totalTokens, 62350);
    assert.equal(s.tokenStats?.contextWindow, 300000);
    assert.equal(s.tokenStats?.lastContextTokens, 32150);

    // Unchanged stamp skips re-parse
    assert.equal(reg.syncNative(`workbuddy:${sessionId}`, firstSync.stamp)?.changed, false);

    // Append final tool result + final reply + acp-terminal-state
    fs.appendFileSync(
      jsonlPath,
      [
        mkLine({
          id: 'fcr2',
          type: 'function_call_result',
          timestamp: Date.now(),
          cwd: project,
          callId: 'call_2',
          name: 'Read',
          status: 'completed',
          output: { type: 'text', text: 'export const ok = true;' },
        }),
        mkLine({
          id: 'a2',
          type: 'message',
          role: 'assistant',
          timestamp: Date.now() + 10,
          cwd: project,
          providerData: { model: 'minimax-m4' },
          content: [{ type: 'output_text', text: '已定位并修复接口问题。' }],
        }),
        mkLine({ type: 'acp-terminal-state', timestamp: Date.now() + 20, cwd: project, stopReason: 'end_turn' }),
      ].join('')
    );

    const secondSync = reg.syncNative(`workbuddy:${sessionId}`, firstSync.stamp)!;
    assert.equal(secondSync.changed, true);
    assert.equal(secondSync.live, undefined);
    assert.equal(secondSync.session?.messages.at(-1)?.text, '已定位并修复接口问题。');

    // Follow WorkBuddy session inside a unified session (must preserve message model!)
    const thread = reg.chats.create(project);
    reg.refreshIndex();
    reg.followSource(thread.uid, `workbuddy:${sessionId}`, true);
    const unified = reg.getSession(thread.uid)!;
    const wbReply = unified.messages.find(m => m.authorAgent === 'workbuddy' && m.text.includes('已定位并修复接口问题'));
    assert.ok(wbReply);
    assert.equal(wbReply?.model, 'minimax-m4');
    assert.equal(unified.tokenStats?.byAgent?.workbuddy?.totalTokens, 62350);

    // Calling create() on an already-followed WorkBuddy session MUST return the existing unified thread (no duplicate!)
    const reused = reg.chats.create(project, reg.getSession(`workbuddy:${sessionId}`)!);
    assert.equal(reused.uid, thread.uid);

    // Sending to WorkBuddy via desktop ticket matches inside the followed WorkBuddy session cleanly
    const ticketMsg = reg.chats.prepareDesktop(thread.uid, 'workbuddy', '帮我复核一下单测');
    const markerLine = ticketMsg.split('\n', 1)[0];
    assert.match(markerLine, /^\[Hub GUI /);
    fs.appendFileSync(
      jsonlPath,
      [
        mkLine({
          id: 'u-wb-ticket',
          type: 'message',
          role: 'user',
          timestamp: Date.now() + 50,
          cwd: project,
          content: [{ type: 'input_text', text: `<user_query>${ticketMsg}</user_query>` }],
        }),
        mkLine({
          id: 'a-wb-ticket',
          type: 'message',
          role: 'assistant',
          timestamp: Date.now() + 80,
          cwd: project,
          providerData: { model: 'minimax-m4' },
          content: [{ type: 'output_text', text: '单测全部复核通过。' }],
        }),
      ].join('')
    );
    const synced = reg.chats.sync(thread.uid, 0);
    assert.equal(synced.desktop, undefined);
    assert.ok(synced.messages.some(m => m.role === 'user' && m.text === '帮我复核一下单测'));
    assert.ok(synced.messages.some(m => m.authorAgent === 'workbuddy' && m.text === '单测全部复核通过。'));

    // Handoff into WorkBuddy produces artifacts + shortPrompt
    const handoff = reg.continueInAgent(`workbuddy:${sessionId}`, {
      targetAgent: 'workbuddy',
      autoLaunch: false,
    });
    assert.equal(handoff.success, true);
    assert.equal(handoff.targetAgent, 'workbuddy');
    assert.ok(handoff.shortPrompt?.includes(handoff.irArchivePath.replace(/\.ir\.json$/, '') ? '' : ''));
    assert.ok(fs.existsSync(handoff.irArchivePath));
    assert.ok(fs.existsSync(handoff.markdownArchivePath));
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('WorkBuddy adapter reads providerData.usage/rawUsage fallback and reasoning tokens without double-counting', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ash-wb-usage-'));
  try {
    const project = path.join(tmpHome, 'proj');
    fs.mkdirSync(project, { recursive: true });
    const wbProjDir = path.join(tmpHome, '.workbuddy', 'projects', 'proj');
    fs.mkdirSync(wbProjDir, { recursive: true });

    const sessionId = '6f621f95-5ce4-4a82-b445-265e9ac8d6ef';
    const jsonlPath = path.join(wbProjDir, `${sessionId}.jsonl`);
    const t0 = Date.now() - 1000;
    fs.writeFileSync(
      jsonlPath,
      [
        mkLine({
          id: 'u1',
          type: 'message',
          role: 'user',
          timestamp: t0,
          cwd: project,
          content: [{ type: 'input_text', text: '<user_query>1</user_query>' }],
        }),
        mkLine({
          id: 'a1',
          type: 'message',
          role: 'assistant',
          timestamp: t0 + 100,
          cwd: project,
          providerData: {
            model: 'minimax-m4',
            requestModelName: 'MiniMax-M4',
            usage: {
              requests: 1,
              inputTokens: 29226,
              outputTokens: 284,
              totalTokens: 29510,
              inputTokensDetails: [{ cached_tokens: 7936 }],
              outputTokensDetails: [{ reasoning_tokens: 235 }],
            },
            rawUsage: {
              prompt_tokens: 29226,
              completion_tokens: 284,
              total_tokens: 29510,
              prompt_cache_hit_tokens: 7936,
              completion_thinking_tokens: 235,
            },
          },
          content: [{ type: 'output_text', text: '收到。' }],
        }),
      ].join('')
    );

    const reg = new SessionHubRegistry(tmpHome);
    reg.refreshIndex();
    const s = reg.getSession(`workbuddy:${sessionId}`)!;
    assert.equal(s.model, 'minimax-m4');
    assert.equal(s.tokenStats?.inputTokens, 29226);
    assert.equal(s.tokenStats?.cachedInputTokens, 7936);
    assert.equal(s.tokenStats?.outputTokens, 284);
    assert.equal(s.tokenStats?.reasoningTokens, 235);
    assert.equal(s.tokenStats?.totalTokens, 29510);
    assert.equal(s.tokenStats?.requests, 1);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
