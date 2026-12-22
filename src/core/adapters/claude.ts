import { attachResult, redact } from '../tool-records';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import {
  classifyToolKind,
  deriveTitle,
  summarizeToolArgs,
  type CanonicalMessage,
  type CanonicalSession,
  type CanonicalSessionSummary,
  type CanonicalToolCall,
} from '../../shared/ir';
import type { HandoffOptions, HandoffResult } from '../../shared/types';
import { launchInTerminal, shellQuotePosix, shellQuoteWinCmd } from '../launcher';
import { ensureDir, findExecutable, walkFiles, type PlatformPaths } from '../paths';
import type { SavedHandoffFiles } from '../store';
import type { AgentAdapter, AgentDescriptor } from './base';

export class ClaudeCodeAdapter implements AgentAdapter {
  readonly descriptor: AgentDescriptor = {
    id: 'claude-code',
    name: 'Claude Code',
    tagline: '原生 JSONL 双向转换 · 支持 claude --resume 续聊',
    accentColor: '#f59e0b',
    continueMode: 'native-session',
    continueLabel: '转入 Claude Code 续聊',
    continueDescription: '通过中间层 IR 写入原生 Claude Code 会话文件，并拉起 claude --resume 直接续聊',
  };

  getStoragePath(paths: PlatformPaths): string {
    return paths.claudeProjectsDir;
  }

  isInstalled(paths: PlatformPaths): boolean {
    return fs.existsSync(paths.claudeProjectsDir) || findExecutable(['claude']) !== null;
  }

  listSessions(paths: PlatformPaths): CanonicalSessionSummary[] {
    const files = walkFiles(paths.claudeProjectsDir, (f) => f.endsWith('.jsonl'), 3);
    const summaries: CanonicalSessionSummary[] = [];
    for (const filePath of files) {
      const parsed = this.parseFile(filePath, true);
      if (parsed) summaries.push(parsed.summary);
    }
    return summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  readSession(paths: PlatformPaths, nativeId: string, sourceFilePath?: string): CanonicalSession | null {
    let targetFile = sourceFilePath;
    if (!targetFile || !fs.existsSync(targetFile)) {
      const files = walkFiles(paths.claudeProjectsDir, (f) => path.basename(f, '.jsonl') === nativeId, 3);
      targetFile = files[0];
    }
    if (!targetFile || !fs.existsSync(targetFile)) return null;
    return this.parseFile(targetFile, false)?.session ?? null;
  }

  /**
   * Writer: Converts Canonical IR -> Native Claude Code JSONL (`~/.claude/projects/<encoded-cwd>/<uuid>.jsonl`)
   */
  continueSession(
    paths: PlatformPaths,
    session: CanonicalSession,
    artifacts: SavedHandoffFiles,
    options: HandoffOptions
  ): HandoffResult {
    const newId = crypto.randomUUID();
    const cwd = options.workspaceOverride || session.workspacePath || paths.home;
    const encodedCwd = encodeClaudeProjectDir(cwd);
    const projectDir = path.join(paths.claudeProjectsDir, encodedCwd);
    ensureDir(projectDir);
    const outFile = path.join(projectDir, `${newId}.jsonl`);

    const now = new Date();

    const rows: Record<string, unknown>[] = [];
    let parentUuid: string | null = null;

    const pushRow = (role: 'user' | 'assistant', text: string, ts: string) => {
      const uuid = crypto.randomUUID();
      rows.push({
        parentUuid,
        isSidechain: false,
        userType: 'external',
        cwd,
        sessionId: newId,
        version: '1.0.0',
        type: role,
        uuid,
        timestamp: ts,
        message: {
          role,
          content: role === 'user' ? text : [{ type: 'text', text }],
        },
      });
      parentUuid = uuid;
    };

    for (const turn of artifacts.turns) {
      pushRow(turn.role, turn.text, turn.timestamp || now.toISOString());
    }

    fs.writeFileSync(outFile, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf-8');

    const claudeBin = findExecutable(['claude']);
    const launchCmd = claudeBin
      ? `${process.platform === 'win32' ? shellQuoteWinCmd(claudeBin) : shellQuotePosix(claudeBin)} --resume ${newId}`
      : `claude --resume ${newId}`;

    let launched = false;
    if (options.autoLaunch !== false) {
      launched = launchInTerminal(launchCmd, cwd, paths.hubDataDir);
    }

    return {
      success: true,
      sourceUid: session.uid,
      targetAgent: 'claude-code',
      mode: 'native-session',
      createdSessionId: newId,
      createdSessionPath: outFile,
      irArchivePath: artifacts.irPath,
      markdownArchivePath: artifacts.markdownPath,
      handoffPrompt: artifacts.handoffPrompt,
      launchCommand: launchCmd,
      launchCwd: cwd,
      launched,
      message: launched
        ? `已生成原生 Claude Code 会话 (${newId.slice(0, 8)}…) 并拉起终端执行 claude --resume`
        : `已生成原生 Claude Code 会话文件，可在终端运行：${launchCmd}`,
    };
  }

  private parseFile(
    filePath: string,
    summaryOnly: boolean
  ): { summary: CanonicalSessionSummary; session?: CanonicalSession } | null {
    let stat: fs.Stats;
    let raw: string;
    try {
      stat = fs.statSync(filePath);
      raw = fs.readFileSync(filePath, 'utf-8');
    } catch {
      return null;
    }

    const nativeId = path.basename(filePath, '.jsonl');
    let workspacePath: string | undefined;
    let gitBranch: string | undefined;
    let model: string | undefined;
    let createdAt = stat.birthtime.toISOString();
    let updatedAt = stat.mtime.toISOString();

    const messages: CanonicalMessage[] = [];
    const filesTouched = new Set<string>();
    const calls = new Map<string, CanonicalToolCall>();
    const commandsRun = new Set<string>();
    let firstUserText = '';
    let lastUserText = '';
    let userCount = 0;

    const lines = raw.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;
      let obj: Record<string, unknown>;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }

      if (typeof obj.cwd === 'string' && !workspacePath) workspacePath = obj.cwd;
      if (typeof obj.gitBranch === 'string' && !gitBranch) gitBranch = obj.gitBranch;
      const ts = typeof obj.timestamp === 'string' ? obj.timestamp : undefined;
      if (ts && i === 0) createdAt = ts;
      if (ts) updatedAt = ts;

      const type = obj.type;
      if (type !== 'user' && type !== 'assistant') continue;
      const msgObj = obj.message as Record<string, unknown> | undefined;
      if (!msgObj) continue;
      if (typeof msgObj.model === 'string') model = msgObj.model;

      const images: string[] = [];
      if (!summaryOnly && Array.isArray(msgObj.content)) {
        for (const block of msgObj.content) {
          if (block?.type === 'tool_result') {
            const tool = calls.get(block.tool_use_id);
            if (tool) attachResult(tool, block.content);
          }
          const source = block?.source;
          if (block?.type === 'image' && source?.type === 'base64' &&
              /^image\/(png|jpe?g|gif|webp)$/i.test(source.media_type) && typeof source.data === 'string') {
            images.push('data:' + source.media_type + ';base64,' + source.data);
          }
        }
      }
      const { text, toolCalls } = parseClaudeContent(msgObj.content, summaryOnly, filesTouched, commandsRun, calls);
      if (!text && !toolCalls.length && !images.length) continue;

      if (type === 'user' && text) {
        userCount++;
        if (!firstUserText) firstUserText = text;
        lastUserText = text;
      }

      if (!summaryOnly) {
        messages.push({
          id: typeof obj.uuid === 'string' ? obj.uuid : `claude-${i}`,
          role: type,
          images: images.length ? images : undefined,
          timestamp: ts,
          text,
          model: type === 'assistant' ? model : undefined,
          toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
        });
      } else {
        messages.push({ id: `s-${i}`, role: type, text: '' });
      }
    }

    if (messages.length === 0) return null;

    const summary: CanonicalSessionSummary = {
      uid: `claude-code:${nativeId}`,
      agent: 'claude-code',
      nativeId,
      title: deriveTitle(firstUserText, `Claude 会话 ${nativeId.slice(0, 8)}`),
      workspacePath,
      gitBranch,
      model,
      createdAt,
      updatedAt,
      messageCount: messages.length,
      userMessageCount: userCount,
      preview: deriveTitle(lastUserText || firstUserText, '（暂无对话正文）'),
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
        filesTouched: [...filesTouched],
        commandsRun: [...commandsRun],
        metadata: { sourceFormat: 'claude-code-jsonl' },
      },
    };
  }
}

function encodeClaudeProjectDir(cwd: string): string {
  return cwd.replace(/[:\\/]/g, '-');
}

function parseClaudeContent(
  content: unknown,
  summaryOnly: boolean,
  files: Set<string>,
  commands: Set<string>,
  calls: Map<string, CanonicalToolCall>
): { text: string; toolCalls: CanonicalToolCall[] } {
  if (typeof content === 'string') return { text: content.trim(), toolCalls: [] };
  if (!Array.isArray(content)) return { text: '', toolCalls: [] };
  const textParts: string[] = [];
  const toolCalls: CanonicalToolCall[] = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    const b = block as Record<string, unknown>;
    if (b.type === 'text' && typeof b.text === 'string') {
      textParts.push(b.text);
    } else if (b.type === 'tool_use' && !summaryOnly) {
      const name = String(b.name || 'tool');
      const input = b.input && typeof b.input === 'object' ? (b.input as Record<string, unknown>) : undefined;
      toolCalls.push({
        name,
        kind: classifyToolKind(name),
        summary: redact(summarizeToolArgs(name, input)),
        args: input,
      });
      if (typeof b.id === 'string') calls.set(b.id, toolCalls[toolCalls.length - 1]);
      if (input) {
        if (typeof input.file_path === 'string') files.add(input.file_path);
        if (typeof input.command === 'string') commands.add(input.command.slice(0, 180));
      }
    }
  }
  return { text: textParts.join('\n').trim(), toolCalls };
}
