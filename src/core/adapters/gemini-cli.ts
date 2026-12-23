import { attachResult, readToolCall } from '../tool-records';
import fs from 'fs';
import path from 'path';
import {
  deriveTitle,
  type CanonicalMessage,
  type CanonicalToolCall,
  type CanonicalSession,
  type CanonicalSessionSummary,
} from '../../shared/ir';
import type { HandoffOptions, HandoffResult } from '../../shared/types';
import { launchInTerminal, shellQuotePosix, shellQuoteWinCmd } from '../launcher';
import { findExecutable, walkFiles, type PlatformPaths } from '../paths';
import type { SavedHandoffFiles } from '../store';
import type { AgentAdapter, AgentDescriptor } from './base';

export class GeminiCliAdapter implements AgentAdapter {
  readonly descriptor: AgentDescriptor = {
    id: 'gemini-cli',
    name: 'Gemini CLI',
    tagline: '读取 ~/.gemini/tmp 会话 · 支持命令行接力续聊',
    accentColor: '#3b82f6',
    continueMode: 'prompt-handoff',
    continueLabel: '转入 Gemini CLI 续聊',
    continueDescription: '通过中间层 IR 生成接力上下文并拉起 gemini CLI 继续对话',
  };

  getStoragePath(paths: PlatformPaths): string {
    return paths.geminiCliTmpDir;
  }

  isInstalled(paths: PlatformPaths): boolean {
    return fs.existsSync(paths.geminiCliTmpDir) || findExecutable(['gemini']) !== null;
  }

  listSessions(paths: PlatformPaths): CanonicalSessionSummary[] {
    const files = walkFiles(
      paths.geminiCliTmpDir,
      (f) => f.endsWith('.json') && f.includes(`${path.sep}chats${path.sep}`),
      4
    );
    const summaries: CanonicalSessionSummary[] = [];
    for (const f of files) {
      const parsed = this.parseFile(f, true);
      if (parsed) summaries.push(parsed.summary);
    }
    return summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  readSession(paths: PlatformPaths, nativeId: string, sourceFilePath?: string): CanonicalSession | null {
    let targetFile = sourceFilePath;
    if (!targetFile || !fs.existsSync(targetFile)) {
      const files = walkFiles(paths.geminiCliTmpDir, (f) => path.basename(f, '.json') === nativeId, 4);
      targetFile = files[0];
    }
    if (!targetFile || !fs.existsSync(targetFile)) return null;
    return this.parseFile(targetFile, false)?.session ?? null;
  }

  continueSession(
    paths: PlatformPaths,
    session: CanonicalSession,
    artifacts: SavedHandoffFiles,
    options: HandoffOptions
  ): HandoffResult {
    const cwd = options.workspaceOverride || session.workspacePath || paths.home;
    const bin = findExecutable(['gemini']);
    const fileRequest = '请分段读取接力文件直到文末的接力要求，然后按要求继续。文件路径为 ' + artifacts.promptFilePath;
    const launchCmd =
      process.platform === 'win32'
        ? `${bin ? shellQuoteWinCmd(bin) : 'gemini'} -i ${shellQuoteWinCmd(fileRequest)}`
        : Buffer.byteLength(artifacts.handoffPrompt) > 90000
          ? `${bin ? shellQuotePosix(bin) : 'gemini'} -i ${shellQuotePosix(fileRequest)}`
          : `${bin ? shellQuotePosix(bin) : 'gemini'} -i "$(cat ${shellQuotePosix(artifacts.promptFilePath)})"`;

    let launched = false;
    if (options.autoLaunch !== false && bin) {
      launched = launchInTerminal(launchCmd, cwd, paths.hubDataDir);
    }

    return {
      success: true,
      sourceUid: session.uid,
      targetAgent: 'gemini-cli',
      mode: 'prompt-handoff',
      irArchivePath: artifacts.irPath,
      markdownArchivePath: artifacts.markdownPath,
      handoffPrompt: artifacts.handoffPrompt,
      launchCommand: launchCmd,
      launchCwd: cwd,
      launched,
      message: launched
        ? '已生成接力上下文并拉起 Gemini CLI 续聊'
        : '已生成 Gemini CLI 接力包并复制到剪贴板，可在终端运行上述命令续聊',
    };
  }

  private parseFile(
    filePath: string,
    summaryOnly: boolean
  ): { summary: CanonicalSessionSummary; session?: CanonicalSession } | null {
    let stat: fs.Stats;
    let obj: Record<string, unknown>;
    try {
      stat = fs.statSync(filePath);
      obj = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    } catch {
      return null;
    }

    const nativeId = typeof obj.sessionId === 'string' ? obj.sessionId : path.basename(filePath, '.json');
    const rawMsgs = Array.isArray(obj.messages) ? obj.messages : [];
    const messages: CanonicalMessage[] = [];
    const files = new Set<string>();
    const commands = new Set<string>();
    let firstUser = '';
    let lastUser = '';
    let userCount = 0;

    for (let i = 0; i < rawMsgs.length; i++) {
      const m = rawMsgs[i] as Record<string, unknown>;
      if (!m || !['user', 'gemini', 'assistant', 'model'].includes(String(m.type ?? m.role))) continue;
      const role = m.type === 'user' || m.role === 'user' ? 'user' : 'assistant';
      const blocks = Array.isArray(m.content) ? m.content : [];
      const text = typeof m.content === 'string' ? m.content.trim() :
        blocks.map(block => block?.text).filter(Boolean).join('\n').trim();
      const rawCalls = Array.isArray(m.toolCalls) ? m.toolCalls : [];
      const toolCalls: CanonicalToolCall[] = [];
      if (!summaryOnly) {
        for (const call of rawCalls) {
          if (!call?.name) continue;
          const tool = readToolCall({ name: call.name, arguments: JSON.stringify(call.args ?? {}) }, files, commands);
          const result = call.result ?? call.resultDisplay;
          attachResult(tool, typeof result === 'object' ? JSON.stringify(result) : result);
          toolCalls.push(tool);
        }
      }
      if (!text && !rawCalls.length) continue;
      if (role === 'user') {
        userCount++;
        if (!firstUser) firstUser = text;
        lastUser = text;
      }
      if (!summaryOnly) {
        messages.push({
          id: `gemini-${i}`,
          role,
          toolCalls: toolCalls.length ? toolCalls : undefined,
          timestamp: typeof m.timestamp === 'string' ? m.timestamp : undefined,
          text,
        });
      } else {
        messages.push({ id: `s-${i}`, role, text: '' });
      }
    }

    if (messages.length === 0) return null;

    let workspacePath = [obj.workspacePath, obj.cwd].find((value): value is string =>
      typeof value === 'string' && path.isAbsolute(value));
    if (!workspacePath) {
      const marker = path.resolve(path.dirname(filePath), '..', '.project_root');
      try {
        if (fs.lstatSync(marker).isFile() && fs.statSync(marker).size <= 4096) {
          const workspace = fs.readFileSync(marker, 'utf8').trim();
          if (path.isAbsolute(workspace)) workspacePath = workspace;
        }
      } catch { /* A missing project marker leaves the workspace unknown. */ }
    }
    const summary: CanonicalSessionSummary = {
      workspacePath,
      uid: `gemini-cli:${nativeId}`,
      agent: 'gemini-cli',
      nativeId,
      title: deriveTitle(firstUser, `Gemini CLI ${nativeId.slice(0, 8)}`),
      createdAt: typeof obj.startTime === 'string' ? obj.startTime : stat.birthtime.toISOString(),
      updatedAt: typeof obj.lastUpdated === 'string' ? obj.lastUpdated : stat.mtime.toISOString(),
      messageCount: messages.length,
      userMessageCount: userCount,
      preview: deriveTitle(lastUser || firstUser, '（暂无对话正文）'),
      sourceFilePath: filePath,
      fileSizeBytes: stat.size,
    };

    if (summaryOnly) return { summary };
    return {
      summary,
      session: {
        ...summary,
        irVersion: '1.0',
        messages,
        activeContext: {
          wasCompacted: false,
          messages,
          charCount: messages.reduce((acc, m) => acc + m.text.length, 0),
        },
        filesTouched: [...files],
        commandsRun: [...commands],
        metadata: { sourceFormat: 'gemini-cli-json' },
      },
    };
  }
}
