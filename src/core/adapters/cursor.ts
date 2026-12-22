import fs from 'fs';
import type { CanonicalSession, CanonicalSessionSummary } from '../../shared/ir';
import type { HandoffOptions, HandoffResult } from '../../shared/types';
import {
  launchDesktopApp,
  pasteShortcutLabel,
  resolveDesktopAppPath,
  type DesktopAppCandidates,
} from '../launcher';
import type { PlatformPaths } from '../paths';
import type { SavedHandoffFiles } from '../store';
import type { AgentAdapter, AgentDescriptor } from './base';

const CURSOR_DESKTOP_APPS: DesktopAppCandidates = {
  darwin: ['/Applications/Cursor.app', '~/Applications/Cursor.app'],
  win32: [
    '%LOCALAPPDATA%\\Programs\\cursor\\Cursor.exe',
    '%LOCALAPPDATA%\\Cursor\\Cursor.exe',
    '%PROGRAMFILES%\\cursor\\Cursor.exe',
    'cursor',
  ],
  linux: ['cursor', '/usr/bin/cursor'],
};

/**
 * Cursor IDE Adapter.
 * Writer generates a clean Handoff Packet + copies it to clipboard + brings Cursor to foreground
 * (and Cursor can also mount our built-in Universal MCP Server for zero-copy live handoff!).
 */
export class CursorAdapter implements AgentAdapter {
  readonly descriptor: AgentDescriptor = {
    id: 'cursor',
    name: 'Cursor',
    tagline: '接力上下文 + 通用 MCP Server 无缝接入 Cursor / Windsurf / Cline',
    accentColor: '#ec4899',
    continueMode: 'prompt-handoff',
    continueLabel: '转入 Cursor 续聊',
    continueDescription: '通过中间层 IR 生成接力上下文并复制到剪贴板，自动唤起 Cursor（也支持通过内置 MCP 直接拉取）',
  };

  getStoragePath(paths: PlatformPaths): string {
    return paths.cursorStorageDir;
  }

  isInstalled(paths: PlatformPaths): boolean {
    return fs.existsSync(paths.cursorStorageDir) || resolveDesktopAppPath(CURSOR_DESKTOP_APPS) !== null;
  }

  listSessions(): CanonicalSessionSummary[] {
    return [];
  }

  readSession(): CanonicalSession | null {
    return null;
  }

  continueSession(
    _paths: PlatformPaths,
    session: CanonicalSession,
    artifacts: SavedHandoffFiles,
    options: HandoffOptions
  ): HandoffResult {
    const shortcut = pasteShortcutLabel();
    const shortPrompt = [
      '请先完整读取这份跨 Agent 会话接力包，了解背景与进度后继续任务：',
      artifacts.promptFilePath,
      ...(options.extraInstruction?.trim() ? [`本次补充要求：${options.extraInstruction.trim()}`] : []),
    ].join('\n');

    let launched = false;
    if (options.autoLaunch !== false) {
      launched = launchDesktopApp(CURSOR_DESKTOP_APPS);
    }

    return {
      success: true,
      sourceUid: session.uid,
      targetAgent: 'cursor',
      mode: 'prompt-handoff',
      irArchivePath: artifacts.irPath,
      markdownArchivePath: artifacts.markdownPath,
      handoffPrompt: artifacts.handoffPrompt,
      shortPrompt,
      launched,
      message: launched
        ? `已生成接力包并复制到剪贴板、已唤起 Cursor，直接 ${shortcut} 回车即可无缝续聊`
        : `已生成接力包并复制到剪贴板，在 Cursor / Windsurf / 任意 Agent 对话框按 ${shortcut} 即可继续`,
    };
  }
}
