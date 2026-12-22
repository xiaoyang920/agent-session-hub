import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildAntigravityDeepLink,
  buildTerminalScriptContent,
  expandCandidatePath,
  launchDeepLink,
  pasteShortcutLabel,
  resolveDesktopAppPath,
  setExternalUrlOpener,
  shellQuotePosix,
  shellQuoteWinCmd,
  writeTerminalLauncherScript,
} from '../src/core/launcher';
import { SessionHubRegistry } from '../src/core/registry';

test('launcher generates native macOS .command and Windows UTF-8 .cmd scripts with safe quoting', () => {
  const mac = buildTerminalScriptContent(
    `'codex' resume abc-123`,
    `/Users/dev/my project/中文目录`,
    'darwin'
  );
  assert.equal(mac.ext, '.command');
  assert.ok(mac.content.startsWith('#!/bin/zsh\n'));
  assert.ok(mac.content.includes(`cd '/Users/dev/my project/中文目录'\n`));
  assert.ok(mac.content.includes(`'codex' resume abc-123\n`));

  const winCmd = `${shellQuoteWinCmd('C:\\Program Files\\Antigravity\\agy.exe')} --prompt-interactive ${shellQuoteWinCmd('读取 100% 完整文件 C:\\Users\\dev\\接力.md')}`;
  const win = buildTerminalScriptContent(winCmd, 'D:\\Work Space\\中文项目', 'win32');
  assert.equal(win.ext, '.cmd');
  assert.ok(win.content.includes('@echo off\r\nchcp 65001 >nul\r\n'));
  assert.ok(win.content.includes('cd /d "D:\\Work Space\\中文项目"\r\n'));
  assert.ok(win.content.includes('100%%'));
  assert.ok(win.content.includes('"C:\\Program Files\\Antigravity\\agy.exe"'));

  assert.equal(shellQuotePosix(`it's ok`), `'it'\\''s ok'`);
  assert.equal(pasteShortcutLabel('darwin'), '⌘V');
  assert.equal(pasteShortcutLabel('win32'), 'Ctrl+V');
});

test('writeTerminalLauncherScript creates executable scripts and prunes stale launchers', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ash-launcher-test-'));
  try {
    const first = writeTerminalLauncherScript('echo hello', tmpDir, { baseDir: tmpDir, platform: 'darwin' });
    assert.ok(fs.existsSync(first));
    assert.ok(first.endsWith('.command'));
    if (process.platform !== 'win32') {
      const mode = fs.statSync(first).mode & 0o777;
      assert.equal(mode, 0o700);
    }

    const winScript = writeTerminalLauncherScript('echo hello', 'C:\\repo', { baseDir: tmpDir, platform: 'win32' });
    assert.ok(fs.existsSync(winScript));
    assert.ok(winScript.endsWith('.cmd'));
    assert.ok(fs.readFileSync(winScript, 'utf-8').includes('chcp 65001 >nul\r\n'));

    for (let i = 0; i < 24; i++) {
      writeTerminalLauncherScript(`echo ${i}`, tmpDir, { baseDir: tmpDir, platform: 'darwin' });
    }
    const remaining = fs.readdirSync(path.join(tmpDir, 'launchers')).filter((f) => f.startsWith('launch-'));
    assert.ok(remaining.length <= 20);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('resolveDesktopAppPath expands Windows env vars and Antigravity handoff exposes shortPrompt and launchCwd', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ash-win-env-test-'));
  const prevLocalAppData = process.env.LOCALAPPDATA;
  try {
    const fakeLocalAppData = path.join(tmpHome, 'AppData', 'Local');
    const fakeAgExe = path.join(fakeLocalAppData, 'Programs', 'Antigravity', 'Antigravity.exe');
    fs.mkdirSync(path.dirname(fakeAgExe), { recursive: true });
    fs.writeFileSync(fakeAgExe, 'stub', 'utf-8');
    process.env.LOCALAPPDATA = fakeLocalAppData;

    const expandedWin = expandCandidatePath(
      '%LOCALAPPDATA%\\Programs\\Antigravity\\Antigravity.exe',
      'win32'
    );
    assert.equal(expandedWin, `${fakeLocalAppData}\\Programs\\Antigravity\\Antigravity.exe`);

    const found = resolveDesktopAppPath(
      { win32: [path.join('%LOCALAPPDATA%', 'Programs', 'Antigravity', 'Antigravity.exe')] },
      'win32'
    );
    assert.equal(found, fakeAgExe);

    // Seed a Codex session and verify Antigravity handoff returns shortPrompt + launchCwd + full handoffPrompt
    const codexDir = path.join(tmpHome, '.codex', 'sessions', '2026', '12', '21');
    fs.mkdirSync(codexDir, { recursive: true });
    const id = '22222222-3333-4444-5555-666666666666';
    fs.writeFileSync(
      path.join(codexDir, `rollout-2026-12-21T12-00-00-${id}.jsonl`),
      [
        { type: 'session_meta', timestamp: '2026-12-21T12:00:00Z', payload: { id, cwd: tmpHome } },
        {
          type: 'response_item',
          timestamp: '2026-12-21T12:00:01Z',
          payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '测试 Windows 接力' }] },
        },
      ]
        .map((r) => JSON.stringify(r))
        .join('\n') + '\n',
      'utf-8'
    );

    const registry = new SessionHubRegistry(tmpHome);
    registry.refreshIndex();
    const res = registry.continueInAgent(`codex:${id}`, {
      targetAgent: 'antigravity',
      autoLaunch: false,
      extraInstruction: '继续检查打包脚本',
    });
    assert.equal(res.success, true);
    assert.ok(res.shortPrompt && res.shortPrompt.includes('.handoff.md'));
    assert.ok(res.shortPrompt && res.shortPrompt.includes('继续检查打包脚本'));
    assert.ok(res.deepLinkUrl && res.deepLinkUrl.startsWith('antigravity://open?prompt='));
    assert.ok(res.deepLinkUrl.length < 2048);
    assert.equal(res.launchCwd, tmpHome);
    assert.ok(res.launchCommand && res.launchCommand.includes('--prompt-interactive'));

    // Verify oversized prompt falls back cleanly to file path and respects URL limit
    const huge = '超长补充说明'.repeat(400);
    const link = buildAntigravityDeepLink(huge, 'C:\\Users\\dev\\.agent-session-hub\\handoffs\\x.handoff.md');
    assert.ok(link.startsWith('antigravity://open?prompt='));
    assert.ok(link.length < 2048);
    assert.ok(decodeURIComponent(link).includes('x.handoff.md'));

    // Verify custom externalUrlOpener hook receives exact deep link
    let openedUrl = '';
    setExternalUrlOpener((u) => {
      openedUrl = u;
    });
    try {
      assert.equal(launchDeepLink(link), true);
      assert.equal(openedUrl, link);
    } finally {
      setExternalUrlOpener(null);
    }
  } finally {
    if (prevLocalAppData === undefined) {
      delete process.env.LOCALAPPDATA;
    } else {
      process.env.LOCALAPPDATA = prevLocalAppData;
    }
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
