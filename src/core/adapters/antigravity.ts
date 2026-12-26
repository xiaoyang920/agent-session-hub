import { unwrapAntigravityUserText } from '../message-text';
import { NativeTurn } from '../direct-checkpoint';
import { attachResult, redact } from '../tool-records';
import fs from 'fs';
import path from 'path';
import {
  classifyToolKind,
  deriveTitle,
  summarizeToolArgs,
  type ActiveContextWindow,
  type CanonicalMessage,
  type CanonicalSession,
  type CanonicalSessionSummary,
  type CanonicalToolCall,
  type SessionTokenStats,
  type TokenUsageBucket,
} from '../../shared/ir';
import type { HandoffOptions, HandoffResult } from '../../shared/types';
import {
  buildAntigravityDeepLink,
  launchDeepLink,
  launchDesktopApp,
  launchInTerminal,
  pasteShortcutLabel,
  resolveDesktopAppPath,
  shellQuotePosix,
  shellQuoteWinCmd,
  type DesktopAppCandidates,
} from '../launcher';
import { findExecutable, type PlatformPaths } from '../paths';
import { querySqliteReadOnly } from '../sqlite-reader';
import type { SavedHandoffFiles } from '../store';
import type { AgentAdapter, AgentDescriptor } from './base';

interface AgSummaryRow {
  conversation_id: string;
  title?: string | null;
  preview?: string | null;
  workspace_uris?: string | null;
  parent_conversation_id?: string | null;
  nesting_depth?: number | null;
  killed?: number | null;
  last_modified_time?: string | number | null;
}

export const ANTIGRAVITY_DESKTOP_APPS: DesktopAppCandidates = {
  darwin: [
    '/Applications/Antigravity.app',
    '~/Applications/Antigravity.app',
    '/Applications/Antigravity IDE.app',
    '~/Applications/Antigravity IDE.app',
  ],
  win32: [
    '%LOCALAPPDATA%\\Programs\\Antigravity\\Antigravity.exe',
    '%LOCALAPPDATA%\\Programs\\Antigravity IDE\\Antigravity.exe',
    '%LOCALAPPDATA%\\Antigravity\\Antigravity.exe',
    '%PROGRAMFILES%\\Antigravity\\Antigravity.exe',
    '%PROGRAMFILES%\\Antigravity IDE\\Antigravity.exe',
    'antigravity',
  ],
  linux: ['antigravity', '/usr/bin/antigravity', '/usr/local/bin/antigravity'],
};

export class AntigravityAdapter implements AgentAdapter {
  readonly descriptor: AgentDescriptor = {
    id: 'antigravity',
    name: 'Google Antigravity',
    tagline: '读取主会话列表与 transcript.jsonl · 自动过滤子代理 · 支持桌面端 & agy 续聊',
    accentColor: '#6366f1',
    continueMode: 'api-handoff',
    continueLabel: '转入 Antigravity 续聊',
    continueDescription: '通过中间层 IR 生成接力包并唤起 Antigravity 桌面端（也支持一键改用 agy 终端续聊）',
  };

  getStoragePath(paths: PlatformPaths): string {
    return paths.antigravityBrainDir;
  }

  isInstalled(paths: PlatformPaths): boolean {
    return (
      fs.existsSync(paths.antigravityBrainDir) ||
      findExecutable(['agy']) !== null ||
      resolveDesktopAppPath(ANTIGRAVITY_DESKTOP_APPS) !== null
    );
  }

  listSessions(paths: PlatformPaths): CanonicalSessionSummary[] {
    if (!fs.existsSync(paths.antigravityBrainDir)) return [];
    const dbMeta = this.loadSummariesDb(paths);

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(paths.antigravityBrainDir, { withFileTypes: true });
    } catch {
      return [];
    }

    const summaries: CanonicalSessionSummary[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const meta = dbMeta.get(entry.name);
      // Filter out internal subagent conversations (nesting_depth > 0 or has parent_conversation_id)
      if (meta && ((meta.nesting_depth && meta.nesting_depth > 0) || (meta.parent_conversation_id && meta.parent_conversation_id.trim()))) {
        continue;
      }

      const transcriptPath = path.join(
        paths.antigravityBrainDir,
        entry.name,
        '.system_generated',
        'logs',
        'transcript.jsonl'
      );
      if (!fs.existsSync(transcriptPath)) continue;
      const parsed = this.parseTranscript(entry.name, transcriptPath, meta, true);
      if (parsed) {
        summaries.push(parsed.summary);
      }
    }
    return summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  readSession(paths: PlatformPaths, nativeId: string, sourceFilePath?: string): CanonicalSession | null {
    const transcriptPath =
      sourceFilePath && fs.existsSync(sourceFilePath)
        ? sourceFilePath
        : path.join(paths.antigravityBrainDir, nativeId, '.system_generated', 'logs', 'transcript.jsonl');
    if (!fs.existsSync(transcriptPath)) return null;
    const dbMeta = this.loadSummariesDb(paths);
    return this.parseTranscript(nativeId, transcriptPath, dbMeta.get(nativeId), false)?.session ?? null;
  }

  continueSession(
    paths: PlatformPaths,
    session: CanonicalSession,
    artifacts: SavedHandoffFiles,
    options: HandoffOptions
  ): HandoffResult {
    const cwd = options.workspaceOverride || session.workspacePath || paths.home;
    const agyBin = findExecutable(['agy']);
    const hasDesktopApp = resolveDesktopAppPath(ANTIGRAVITY_DESKTOP_APPS) !== null;
    const shortcut = pasteShortcutLabel();

    const shortPromptLines = [
      `请先完整读取这份跨 Agent 会话接力包，了解前文背景、约束与最新进度后继续任务：`,
      artifacts.promptFilePath,
    ];
    if (session.workspacePath) {
      shortPromptLines.push(`原工作区：${session.workspacePath}`);
    }
    if (options.extraInstruction?.trim()) {
      shortPromptLines.push(`本次补充要求：${options.extraInstruction.trim()}`);
    }
    const shortPrompt = shortPromptLines.join('\n');
    const deepLinkUrl = buildAntigravityDeepLink(shortPrompt, artifacts.promptFilePath);

    let launchCmd: string;
    const isLargePrompt = Buffer.byteLength(artifacts.handoffPrompt) > 90000;
    const fileRefPrompt = `请按需分段读取以下接力文件，直到末尾的接力要求，然后根据要求继续。文件路径为 ${artifacts.promptFilePath}`;
    if (process.platform === 'win32' || isLargePrompt) {
      const bin = agyBin
        ? process.platform === 'win32'
          ? shellQuoteWinCmd(agyBin)
          : shellQuotePosix(agyBin)
        : 'agy';
      launchCmd =
        process.platform === 'win32'
          ? `${bin} --prompt-interactive ${shellQuoteWinCmd(fileRefPrompt)}`
          : `${bin} --prompt-interactive ${shellQuotePosix(fileRefPrompt)}`;
    } else {
      const bin = agyBin ? shellQuotePosix(agyBin) : 'agy';
      launchCmd = `${bin} --prompt-interactive "$(cat ${shellQuotePosix(artifacts.promptFilePath)})"`;
    }

    let launched = false;
    let launchedVia: 'deeplink' | 'desktop' | 'cli' | 'none' = 'none';
    if (options.autoLaunch !== false) {
      if (options.launchTarget === 'cli' && agyBin) {
        launched = launchInTerminal(launchCmd, cwd, paths.hubDataDir);
        if (launched) launchedVia = 'cli';
      } else if (hasDesktopApp) {
        // Prefer official antigravity://open?prompt=... deep link so Antigravity opens a new chat pre-filled!
        launched = launchDeepLink(deepLinkUrl);
        if (launched) {
          launchedVia = 'deeplink';
        } else {
          launched = launchDesktopApp(ANTIGRAVITY_DESKTOP_APPS);
          if (launched) launchedVia = 'desktop';
        }
      }
      if (!launched && agyBin) {
        launched = launchInTerminal(launchCmd, cwd, paths.hubDataDir);
        if (launched) launchedVia = 'cli';
      }
    }

    const usesShortClipboard = artifacts.handoffPrompt.length > 4000;
    const clipHint = usesShortClipboard ? '极简接力指令（自动读取完整接力包文件）' : '接力上下文';
    let message: string;
    if (launchedVia === 'deeplink') {
      message = '已直接唤起 Antigravity 新对话并预填接力指令，按回车即可无缝继续';
    } else if (launchedVia === 'desktop') {
      message = `已切到 Antigravity 桌面端并复制${clipHint}，新建对话按 ${shortcut} 回车即可继续`;
    } else if (launchedVia === 'cli') {
      message = `已打开终端运行 agy 注入接力上下文（${clipHint}也已复制到剪贴板）`;
    } else {
      message = `已生成 Antigravity 接力包并复制${clipHint}，打开 Antigravity 按 ${shortcut} 回车即可继续`;
    }

    return {
      success: true,
      sourceUid: session.uid,
      targetAgent: 'antigravity',
      mode: 'api-handoff',
      irArchivePath: artifacts.irPath,
      markdownArchivePath: artifacts.markdownPath,
      handoffPrompt: artifacts.handoffPrompt,
      shortPrompt,
      deepLinkUrl,
      launchCommand: launchCmd,
      launchCwd: cwd,
      launched,
      message,
    };
  }

  private loadSummariesDb(paths: PlatformPaths): Map<string, AgSummaryRow> {
    const map = new Map<string, AgSummaryRow>();
    const rows = querySqliteReadOnly<AgSummaryRow>(
      paths.antigravitySummariesDbPath,
      'SELECT conversation_id, title, preview, workspace_uris, parent_conversation_id, nesting_depth, killed, last_modified_time FROM conversation_summaries'
    );
    for (const r of rows) {
      if (typeof r.conversation_id === 'string' && r.conversation_id) {
        map.set(r.conversation_id, r);
      }
    }
    return map;
  }

  private parseTranscript(
    convId: string,
    filePath: string,
    meta: AgSummaryRow | undefined,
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

    const lines = raw.split('\n');
    let createdAt = stat.birthtime.toISOString();
    let updatedAt = stat.mtime.toISOString();
    let model: string | undefined;

    const messages: CanonicalMessage[] = [];
    const filesTouched = new Set<string>();
    const calls = new Map<string, CanonicalToolCall>();
    const commandsRun = new Set<string>();
    let firstUserText = '';
    let lastUserText = '';
    let userCount = 0;
    let wasCompacted = false;
    let lastCheckpointSummary: string | undefined;
    let lastCheckpointMsgIdx = 0;
    let agUncachedInput = 0;
    let agCachedInput = 0;
    let agOutput = 0;
    let agRequests = 0;
    let lastContextTokens: number | undefined;

    const turn = new NativeTurn();
    let pendingTools: CanonicalToolCall[] = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;
      let obj: Record<string, unknown>;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }

      const ts = typeof obj.created_at === 'string' ? obj.created_at : undefined;
      if (ts && i === 0) createdAt = ts;
      if (ts) updatedAt = ts;

      const type = obj.type;
      if (!summaryOnly) turn.antigravity(obj);
      if (type === 'GENERIC' && pendingTools.length) {
        const call = pendingTools.shift()!;
        if (obj.status === 'RUNNING' && obj.exit_code == null) call.execution = 'running';
        else call.execution = ['ERROR', 'FAILED', 'CANCELED', 'CANCELLED'].includes(String(obj.status)) ||
          !!Number(obj.exit_code) ? 'failed' : 'completed';
        if (Number.isInteger(obj.exit_code) && call.kind === 'shell_run') attachResult(call, 'exit code: ' + obj.exit_code);
      } else if (type === 'TOOL_RESPONSE' || type === 'TOOL_RESULT') {
        const id = obj.tool_call_id ?? obj.call_id;
        const call = typeof id === 'string' && calls.get(id);
        if (call) {
          pendingTools = pendingTools.filter(t => t !== call);
          call.execution = obj.error || obj.is_error || !!Number(obj.exit_code) ? 'failed' : 'completed';
          attachResult(call, obj.content ?? obj.result ?? obj.output);
        }
      } else if (type === 'CHECKPOINT') {
        wasCompacted = true;
        lastCheckpointMsgIdx = messages.length;
        if (!summaryOnly && typeof obj.content === 'string' && obj.content.trim()) {
          lastCheckpointSummary = obj.content.trim();
        }
      } else if (type === 'USER_INPUT') {
        const rawText = typeof obj.content === 'string' ? obj.content : '';
        // Preserve the exact native prefix used by existing timeline cursors.
        // The bridge and timeline separately filter synthetic notices.
        const text = unwrapAntigravityUserText(rawText, true);
        if (!text) continue;
        turn.user(messages.length);
        pendingTools = [];
        userCount++;
        if (!firstUserText) firstUserText = text;
        lastUserText = text;
        if (!summaryOnly) {
          messages.push({
            id: `ag-u-${obj.step_index ?? i}`,
            role: 'user',
            timestamp: ts,
            text,
          });
        } else {
          messages.push({ id: `s-${i}`, role: 'user', text: '' });
        }
      } else if (type === 'PLANNER_RESPONSE') {
        if (typeof obj.model === 'string' && obj.model) {
          model = obj.model;
        }
        const rawIn = typeof obj.input_tokens === 'number' && obj.input_tokens > 0 ? obj.input_tokens : 0;
        const rawCache = typeof obj.cache_read_tokens === 'number' && obj.cache_read_tokens > 0 ? obj.cache_read_tokens : 0;
        const rawOut = typeof obj.output_tokens === 'number' && obj.output_tokens > 0 ? obj.output_tokens : 0;
        if (rawIn || rawCache || rawOut) {
          agUncachedInput += rawIn;
          agCachedInput += rawCache;
          agOutput += rawOut;
          agRequests++;
          if (rawIn + rawCache > 0) lastContextTokens = rawIn + rawCache;
        }
        const text = typeof obj.content === 'string' ? obj.content.trim() : '';
        const rawTools = Array.isArray(obj.tool_calls) ? obj.tool_calls : [];

        const toolCalls: CanonicalToolCall[] = [];
        for (const t of rawTools) {
          if (!t || typeof t !== 'object') continue;
          const tObj = t as Record<string, unknown>;
          const name = String(tObj.name || 'tool');
          const args =
            tObj.args && typeof tObj.args === 'object' ? (tObj.args as Record<string, unknown>) : undefined;
          const tc: CanonicalToolCall = {
            name,
            kind: classifyToolKind(name),
            summary: redact(summarizeToolArgs(name, args)),
            args: summaryOnly ? undefined : args,
          };
          collectAgPaths(args, filesTouched, commandsRun);
          if (!summaryOnly) {
            const id = tObj.id ?? tObj.call_id ?? tObj.tool_call_id;
            if (typeof id === 'string') calls.set(id, tc);
            attachResult(tc, tObj.result ?? tObj.output);
            tc.execution = tObj.error || !!Number(tObj.exit_code) ? 'failed'
              : tObj.result != null || tObj.output != null || tObj.exit_code != null ? 'completed' : 'pending';
          }
          toolCalls.push(tc);
        }

        pendingTools = toolCalls.filter(t => t.execution === 'pending');
        if (!text && toolCalls.length === 0) continue;

        if (!summaryOnly) {
          messages.push({
            id: `ag-a-${obj.step_index ?? i}`,
            role: 'assistant',
            timestamp: ts,
            text,
            model: typeof obj.model === 'string' ? obj.model : model,
            toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
            tokens: {
              input: typeof obj.input_tokens === 'number' ? obj.input_tokens : undefined,
              output: typeof obj.output_tokens === 'number' ? obj.output_tokens : undefined,
              cacheRead: typeof obj.cache_read_tokens === 'number' ? obj.cache_read_tokens : undefined,
            },
          });
        } else {
          messages.push({ id: `s-${i}`, role: 'assistant', text: '' });
        }
      }
    }

    if (messages.length === 0 && userCount === 0) return null;

    const workspacePath = parseWorkspaceUri(meta?.workspace_uris) || inferWorkspaceFromFiles([...filesTouched]);
    const title =
      (meta?.title && meta.title.trim()) || deriveTitle(firstUserText, `Antigravity 会话 ${convId.slice(0, 8)}`);
    const preview =
      (meta?.preview && meta.preview.trim()) || deriveTitle(lastUserText || firstUserText, '（暂无对话正文）');

    const summary: CanonicalSessionSummary = {
      uid: `antigravity:${convId}`,
      agent: 'antigravity',
      nativeId: convId,
      title,
      workspacePath,
      model,
      createdAt,
      updatedAt,
      messageCount: messages.length,
      userMessageCount: userCount,
      preview,
      sourceFilePath: filePath,
      fileSizeBytes: stat.size,
    };

    if (summaryOnly) return { summary };

    const activeMsgs = wasCompacted ? messages.slice(lastCheckpointMsgIdx) : messages;
    const activeChars =
      (lastCheckpointSummary?.length || 0) + activeMsgs.reduce((acc, m) => acc + m.text.length, 0);
    const activeContext: ActiveContextWindow = {
      wasCompacted,
      compactionSummary: lastCheckpointSummary,
      messages: activeMsgs,
      charCount: activeChars,
    };

    const totalInput = agUncachedInput + agCachedInput;
    const totalTokens = totalInput + agOutput;
    let tokenStats: SessionTokenStats | undefined;
    if (totalTokens > 0) {
      const bucket: TokenUsageBucket = {
        inputTokens: totalInput,
        cachedInputTokens: agCachedInput,
        outputTokens: agOutput,
        totalTokens,
        requests: agRequests || undefined,
        lastContextTokens,
      };
      tokenStats = { ...bucket, byAgent: { antigravity: bucket } };
    }

    return {
      summary,
      session: {
        ...summary,
        interruption: turn.interruption,
        irVersion: '1.0',
        messages,
        sourceUsage: lastContextTokens ? { tokens: lastContextTokens } : undefined,
        tokenStats,
        activeContext,
        filesTouched: [...filesTouched],
        commandsRun: [...commandsRun],
        metadata: { sourceFormat: 'antigravity-transcript-jsonl', openUser: turn.openUser, latestLogBytes: Buffer.byteLength(raw) },
      },
    };
  }
}

function parseWorkspaceUri(urisJson: string | null | undefined): string | undefined {
  if (!urisJson) return undefined;
  try {
    const arr = JSON.parse(urisJson);
    if (!Array.isArray(arr) || !arr.length || typeof arr[0] !== 'string') return undefined;
    const raw = arr[0];
    if (raw.startsWith('file:///')) {
      const decoded = decodeURIComponent(raw.slice('file://'.length));
      // On Windows file:///C:/foo -> C:/foo
      return /^\/[A-Za-z]:\//.test(decoded) ? decoded.slice(1) : decoded;
    }
    return raw;
  } catch {
    return undefined;
  }
}

function collectAgPaths(
  args: Record<string, unknown> | undefined,
  files: Set<string>,
  commands: Set<string>
): void {
  if (!args) return;
  for (const k of ['Path', 'AbsolutePath', 'TargetFile', 'file_path', 'path']) {
    const v = args[k];
    if (typeof v === 'string' && v.trim() && !v.includes('/.gemini/antigravity/')) {
      files.add(v.trim());
    }
  }
  for (const k of ['CommandLine', 'command']) {
    const v = args[k];
    if (typeof v === 'string' && v.trim()) {
      commands.add(v.trim().slice(0, 180));
    }
  }
}

function inferWorkspaceFromFiles(pathsList: string[]): string | undefined {
  const repoRoots = new Map<string, number>();
  for (const p of pathsList) {
    const m = p.match(/^((?:\/Users\/[^/]+|\/home\/[^/]+|[A-Za-z]:\\Users\\[^\\]+)[/\\](?:IdeaProjects|Projects|workspace|code|src|repos|dev)[/\\][^/\\]+)/i);
    if (m) {
      repoRoots.set(m[1], (repoRoots.get(m[1]) || 0) + 1);
    }
  }
  let best: string | undefined;
  let bestCount = 0;
  for (const [root, count] of repoRoots.entries()) {
    if (count > bestCount) {
      best = root;
      bestCount = count;
    }
  }
  return best;
}
