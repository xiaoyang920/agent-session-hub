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
  launchDesktopApp,
  launchInTerminal,
  pasteShortcutLabel,
  resolveDesktopAppPath,
  shellQuotePosix,
  shellQuoteWinCmd,
  type DesktopAppCandidates,
} from '../launcher';
import { findExecutable, walkFiles, type PlatformPaths } from '../paths';
import { querySqliteReadOnly } from '../sqlite-reader';
import type { SavedHandoffFiles } from '../store';
import { attachResult, redact } from '../tool-records';
import { unwrapWorkBuddyUserText } from '../message-text';
import type { AgentAdapter, AgentDescriptor } from './base';

export { unwrapWorkBuddyUserText };

interface WbSessionRow {
  id: string;
  cwd?: string | null;
  title?: string | null;
  custom_title?: string | null;
  status?: string | null;
  model?: string | null;
  thought_level?: string | null;
  context_window?: number | null;
  deleted_at?: number | null;
  created_at?: number | null;
  updated_at?: number | null;
}

interface WbUsageRow {
  session_id: string;
  used?: number | null;
  size?: number | null;
}

export const WORKBUDDY_DESKTOP_APPS: DesktopAppCandidates = {
  darwin: ['/Applications/WorkBuddy.app', '~/Applications/WorkBuddy.app'],
  win32: [
    '%LOCALAPPDATA%\\Programs\\WorkBuddy\\WorkBuddy.exe',
    '%PROGRAMFILES%\\WorkBuddy\\WorkBuddy.exe',
    'workbuddy',
  ],
  linux: ['workbuddy', '/usr/bin/workbuddy', '/usr/local/bin/workbuddy'],
};

const WORKBUDDY_BUNDLED_CLI =
  '/Applications/WorkBuddy.app/Contents/Resources/app.asar.unpacked/cli/dist/codebuddy-lite-wb.mjs';

const MAX_INLINE_BLOB_BYTES = 5 * 1024 * 1024;
const MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

function toIso(value: unknown, fallback: string): string {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    const ms = value < 1e12 ? value * 1000 : value;
    const d = new Date(ms);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  if (typeof value === 'string' && value.trim()) {
    const num = Number(value);
    if (Number.isFinite(num) && num > 0) return toIso(num, fallback);
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  return fallback;
}

function isInternalHostDir(filePath: string): boolean {
  return filePath.includes('__workbuddy_cli_host__') || filePath.includes('workbuddy-host-cli');
}

function decodeWorkBuddyProjectDir(dirName: string): string | undefined {
  if (!dirName || dirName.includes('__workbuddy_cli_host__')) return undefined;
  // Encoded like `Users-edy-IdeaProjects-myc-cloud-platform` (no leading dash)
  if (/^[A-Za-z0-9]/.test(dirName) && process.platform !== 'win32') {
    const candidate = '/' + dirName.replace(/-/g, '/');
    if (fs.existsSync(candidate)) return candidate;
  }
  return undefined;
}

export class WorkBuddyAdapter implements AgentAdapter {
  readonly descriptor: AgentDescriptor = {
    id: 'workbuddy',
    name: 'WorkBuddy',
    tagline: '读取 WorkBuddy 本地会话、工具与 Token/缓存统计 · 支持实时同步、统一会话跟进与跨端接力',
    accentColor: '#00c48c',
    continueMode: 'prompt-handoff',
    continueLabel: '转入 WorkBuddy 续聊',
    continueDescription: '通过中间层 IR 生成接力包并复制到剪贴板，自动唤起 WorkBuddy 桌面端直接粘贴继续',
  };

  getStoragePath(paths: PlatformPaths): string {
    return paths.workbuddyProjectsDir;
  }

  isInstalled(paths: PlatformPaths): boolean {
    return (
      fs.existsSync(paths.workbuddyProjectsDir) ||
      fs.existsSync(paths.workbuddyDbPath) ||
      resolveDesktopAppPath(WORKBUDDY_DESKTOP_APPS) !== null
    );
  }

  listSessions(paths: PlatformPaths): CanonicalSessionSummary[] {
    if (!fs.existsSync(paths.workbuddyProjectsDir)) return [];
    const { sessions: dbMeta, usage: usageMeta } = this.loadDbMeta(paths);
    const files = walkFiles(
      paths.workbuddyProjectsDir,
      (f) => f.endsWith('.jsonl') && !isInternalHostDir(f),
      3
    );

    const summaries: CanonicalSessionSummary[] = [];
    for (const filePath of files) {
      const nativeId = path.basename(filePath, '.jsonl');
      const meta = dbMeta.get(nativeId);
      // Skip explicitly soft-deleted records (deleted_at > 0 or -1 cloud placeholders without cwd)
      if (meta && meta.deleted_at !== null && meta.deleted_at !== undefined && meta.deleted_at !== 0) {
        continue;
      }
      const parsed = this.parseFile(paths, filePath, meta, usageMeta.get(nativeId), true);
      if (parsed) {
        summaries.push(parsed.summary);
      }
    }
    return summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  readSession(paths: PlatformPaths, nativeId: string, sourceFilePath?: string): CanonicalSession | null {
    let targetFile = sourceFilePath;
    if (!targetFile || !fs.existsSync(targetFile)) {
      const files = walkFiles(
        paths.workbuddyProjectsDir,
        (f) => path.basename(f, '.jsonl') === nativeId && !isInternalHostDir(f),
        3
      );
      targetFile = files[0];
    }
    if (!targetFile || !fs.existsSync(targetFile)) return null;
    const { sessions: dbMeta, usage: usageMeta } = this.loadDbMeta(paths);
    return this.parseFile(paths, targetFile, dbMeta.get(nativeId), usageMeta.get(nativeId), false)?.session ?? null;
  }

  continueSession(
    paths: PlatformPaths,
    session: CanonicalSession,
    artifacts: SavedHandoffFiles,
    options: HandoffOptions
  ): HandoffResult {
    const cwd = options.workspaceOverride || session.workspacePath || paths.home;
    const shortcut = pasteShortcutLabel();
    const hasDesktop = resolveDesktopAppPath(WORKBUDDY_DESKTOP_APPS) !== null;
    const nodeBin = findExecutable(['node']);
    const hasCli = Boolean(nodeBin && fs.existsSync(WORKBUDDY_BUNDLED_CLI));

    const shortPromptLines = [
      '请先完整读取这份跨 Agent 会话接力包，了解前文背景、约束与最新进度后继续任务：',
      artifacts.promptFilePath,
    ];
    if (session.workspacePath) {
      shortPromptLines.push(`原工作区：${session.workspacePath}`);
    }
    if (options.extraInstruction?.trim()) {
      shortPromptLines.push(`本次补充要求：${options.extraInstruction.trim()}`);
    }
    const shortPrompt = shortPromptLines.join('\n');

    let launchCmd: string | undefined;
    if (hasCli && nodeBin) {
      const refPrompt = `请先完整读取以下接力文件并按末尾要求继续：${artifacts.promptFilePath}`;
      launchCmd =
        process.platform === 'win32'
          ? `${shellQuoteWinCmd(nodeBin)} ${shellQuoteWinCmd(WORKBUDDY_BUNDLED_CLI)} ${shellQuoteWinCmd(refPrompt)}`
          : `CODEBUDDY_FORCE_LITE_WB_BUNDLE=1 ${shellQuotePosix(nodeBin)} ${shellQuotePosix(WORKBUDDY_BUNDLED_CLI)} ${shellQuotePosix(refPrompt)}`;
    }

    let launched = false;
    let launchedVia: 'desktop' | 'cli' | 'none' = 'none';
    if (options.autoLaunch !== false) {
      if (options.launchTarget === 'cli' && launchCmd) {
        launched = launchInTerminal(launchCmd, cwd, paths.hubDataDir);
        if (launched) launchedVia = 'cli';
      } else if (hasDesktop) {
        launched = launchDesktopApp(WORKBUDDY_DESKTOP_APPS);
        if (launched) launchedVia = 'desktop';
      }
      if (!launched && launchCmd) {
        launched = launchInTerminal(launchCmd, cwd, paths.hubDataDir);
        if (launched) launchedVia = 'cli';
      }
    }

    const message =
      launchedVia === 'desktop'
        ? `已唤起 WorkBuddy 并复制接力上下文，新建对话按 ${shortcut} 回车即可继续`
        : launchedVia === 'cli'
          ? '已打开终端拉起 WorkBuddy CLI 注入接力上下文'
          : `已生成 WorkBuddy 接力包并复制到剪贴板，打开 WorkBuddy 按 ${shortcut} 回车即可继续`;

    return {
      success: true,
      sourceUid: session.uid,
      targetAgent: 'workbuddy',
      mode: 'prompt-handoff',
      irArchivePath: artifacts.irPath,
      markdownArchivePath: artifacts.markdownPath,
      handoffPrompt: artifacts.handoffPrompt,
      shortPrompt,
      launchCommand: launchCmd,
      launchCwd: cwd,
      launched,
      message,
    };
  }

  private loadDbMeta(paths: PlatformPaths): {
    sessions: Map<string, WbSessionRow>;
    usage: Map<string, WbUsageRow>;
  } {
    const sessions = new Map<string, WbSessionRow>();
    const usage = new Map<string, WbUsageRow>();
    if (!fs.existsSync(paths.workbuddyDbPath)) return { sessions, usage };
    const rows = querySqliteReadOnly<WbSessionRow>(
      paths.workbuddyDbPath,
      'SELECT id, cwd, title, custom_title, status, model, thought_level, context_window, deleted_at, created_at, updated_at FROM sessions'
    );
    for (const r of rows) {
      if (typeof r.id === 'string' && r.id) sessions.set(r.id, r);
    }
    const usageRows = querySqliteReadOnly<WbUsageRow>(
      paths.workbuddyDbPath,
      'SELECT session_id, used, size FROM session_usage'
    );
    for (const u of usageRows) {
      if (typeof u.session_id === 'string' && u.session_id) usage.set(u.session_id, u);
    }
    return { sessions, usage };
  }

  private resolveBlobDataUrl(paths: PlatformPaths, rawPath: string, fallbackMime?: string): string | undefined {
    try {
      if (!rawPath || rawPath.includes('\0')) return undefined;
      const blobsRoot = path.join(paths.workbuddyDir, 'blobs');
      if (!fs.existsSync(blobsRoot) || !fs.existsSync(rawPath)) return undefined;
      const realRoot = fs.realpathSync(blobsRoot);
      const realFile = fs.realpathSync(rawPath);
      const prefix = realRoot.endsWith(path.sep) ? realRoot : realRoot + path.sep;
      if (!realFile.startsWith(prefix)) return undefined;
      const stat = fs.statSync(realFile);
      if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_INLINE_BLOB_BYTES) return undefined;
      const mime = fallbackMime || MIME_BY_EXT[path.extname(realFile).toLowerCase()];
      if (!mime || !mime.startsWith('image/')) return undefined;
      return `data:${mime};base64,${fs.readFileSync(realFile).toString('base64')}`;
    } catch {
      return undefined;
    }
  }

  private parseFile(
    paths: PlatformPaths,
    filePath: string,
    meta: WbSessionRow | undefined,
    usageRow: WbUsageRow | undefined,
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
    let workspacePath: string | undefined = meta?.cwd?.trim() || undefined;
    const configuredModel: string | undefined = meta?.model?.trim() || undefined;
    const thoughtLevel: string | undefined = meta?.thought_level?.trim() || undefined;
    let replyModel: string | undefined;
    let aiTitle: string | undefined;
    let createdAt = toIso(meta?.created_at, stat.birthtime.toISOString());
    let updatedAt = toIso(meta?.updated_at, stat.mtime.toISOString());
    let firstTsSeen = false;

    let contextWindow =
      (typeof meta?.context_window === 'number' && meta.context_window > 0 ? meta.context_window : undefined) ??
      (typeof usageRow?.size === 'number' && usageRow.size > 0 ? usageRow.size : undefined);
    let lastContextTokens =
      typeof usageRow?.used === 'number' && usageRow.used > 0 ? usageRow.used : undefined;

    let sumInput = 0;
    let sumCached = 0;
    let sumOutput = 0;
    let sumReasoning = 0;
    let sumTotal = 0;
    let requests = 0;

    const messages: CanonicalMessage[] = [];
    const filesTouched = new Set<string>();
    const commandsRun = new Set<string>();
    const calls = new Map<string, CanonicalToolCall>();

    let firstUserText = '';
    let lastUserText = '';
    let userCount = 0;
    let openUser: number | undefined;
    let interruption: CanonicalSession['interruption'];

    const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);

    const extractReasoning = (provider?: Record<string, unknown>): number => {
      if (!provider) return 0;
      const rawU = provider.rawUsage && typeof provider.rawUsage === 'object' ? (provider.rawUsage as Record<string, unknown>) : undefined;
      if (rawU) {
        const direct = num(rawU.completion_thinking_tokens);
        if (direct) return direct;
        const details = rawU.completion_tokens_details && typeof rawU.completion_tokens_details === 'object'
          ? (rawU.completion_tokens_details as Record<string, unknown>) : undefined;
        if (details) {
          const r = num(details.reasoning_tokens);
          if (r) return r;
        }
      }
      const pUsage = provider.usage && typeof provider.usage === 'object' ? (provider.usage as Record<string, unknown>) : undefined;
      if (pUsage && Array.isArray(pUsage.outputTokensDetails)) {
        for (const item of pUsage.outputTokensDetails) {
          if (item && typeof item === 'object') {
            const r = num((item as Record<string, unknown>).reasoning_tokens);
            if (r) return r;
          }
        }
      }
      return 0;
    };

    const recordUsage = (primary: unknown, provider?: Record<string, unknown>) => {
      const tryRecord = (u: unknown): boolean => {
        if (!u || typeof u !== 'object') return false;
        const rec = u as Record<string, unknown>;
        const inp = num(rec.input_tokens) || num(rec.inputTokens) || num(rec.prompt_tokens);
        let cache =
          num(rec.cache_read_input_tokens) ||
          num(rec.cached_input_tokens) ||
          num(rec.prompt_cache_hit_tokens) ||
          num(rec.cached_tokens);
        if (!cache && Array.isArray(rec.inputTokensDetails)) {
          for (const item of rec.inputTokensDetails) {
            if (item && typeof item === 'object') {
              const c = num((item as Record<string, unknown>).cached_tokens);
              if (c) { cache = c; break; }
            }
          }
        }
        if (!cache && rec.prompt_tokens_details && typeof rec.prompt_tokens_details === 'object') {
          cache = num((rec.prompt_tokens_details as Record<string, unknown>).cached_tokens);
        }
        const out = num(rec.output_tokens) || num(rec.outputTokens) || num(rec.completion_tokens);
        const tot = num(rec.total_tokens) || num(rec.totalTokens) || (inp + out);
        if (tot <= 0) return false;
        sumInput += Math.max(inp, cache);
        sumCached += cache;
        sumOutput += out;
        sumReasoning += extractReasoning(provider);
        sumTotal += tot;
        requests++;
        return true;
      };
      if (tryRecord(primary)) return;
      if (provider && tryRecord(provider.usage)) return;
      if (provider) tryRecord(provider.rawUsage);
    };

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

      if (!workspacePath && typeof obj.cwd === 'string' && obj.cwd.trim()) {
        workspacePath = obj.cwd.trim();
      }

      const ts = toIso(obj.timestamp, updatedAt);
      if (obj.timestamp) {
        if (!firstTsSeen) {
          createdAt = ts;
          firstTsSeen = true;
        }
        updatedAt = ts;
      }

      const msgField = obj.message && typeof obj.message === 'object' ? (obj.message as Record<string, unknown>) : undefined;
      const rowProvider = obj.providerData && typeof obj.providerData === 'object'
        ? (obj.providerData as Record<string, unknown>)
        : undefined;
      recordUsage(msgField?.usage ?? obj.usage, rowProvider);

      const type = obj.type;
      if (type === 'ai-title' && typeof obj.aiTitle === 'string' && obj.aiTitle.trim()) {
        aiTitle = obj.aiTitle.trim();
        continue;
      }
      if (type === 'session-meta') {
        const cw = obj.contextWindow as Record<string, unknown> | undefined;
        const limit = cw?.maxTokens ?? cw?.limit ?? cw?.size ?? cw?.window;
        if (typeof limit === 'number' && limit > 0) contextWindow = limit;
        continue;
      }
      if (type === 'context-usage') {
        if (typeof obj.contextTokens === 'number' && obj.contextTokens > 0) {
          lastContextTokens = obj.contextTokens;
        }
        continue;
      }
      if (type === 'acp-terminal-state') {
        const stopReason = typeof obj.stopReason === 'string' ? obj.stopReason : '';
        if (stopReason === 'cancelled' || stopReason === 'aborted') {
          if (openUser !== undefined) {
            interruption = { userIndex: openUser, reason: '原生任务已中止' };
          }
        }
        openUser = undefined;
        continue;
      }

      if (type === 'message') {
        const role = obj.role;
        const provider = rowProvider;
        const msgModel =
          (typeof provider?.model === 'string' && provider.model) ||
          (typeof provider?.requestModelName === 'string' && provider.requestModelName) ||
          (typeof obj.model === 'string' && obj.model) ||
          replyModel ||
          configuredModel;
        if (role === 'assistant' && msgModel) replyModel = msgModel;

        const contentArr = Array.isArray(obj.content) ? obj.content : [];
        if (role === 'user') {
          const textParts: string[] = [];
          const images: string[] = [];
          for (const block of contentArr) {
            if (!block || typeof block !== 'object') continue;
            const b = block as Record<string, unknown>;
            if ((b.type === 'input_text' || b.type === 'text') && typeof b.text === 'string') {
              textParts.push(b.text);
            } else if (!summaryOnly && b.type === 'image_blob_ref' && typeof b.blob_path === 'string') {
              const dataUrl = this.resolveBlobDataUrl(
                paths,
                b.blob_path,
                typeof b.mime === 'string' ? b.mime : undefined
              );
              if (dataUrl) images.push(dataUrl);
            } else if (!summaryOnly && (b.type === 'input_image' || b.type === 'image_url')) {
              const url = typeof b.image_url === 'string' ? b.image_url : (b.image_url as { url?: string })?.url;
              if (typeof url === 'string' && url.startsWith('data:image/')) images.push(url);
            }
          }
          const clean = unwrapWorkBuddyUserText(textParts.join('\n'));
          if (!clean && images.length === 0) continue;
          userCount++;
          if (!firstUserText) firstUserText = clean || '（图片消息）';
          lastUserText = clean || '（图片消息）';
          openUser = messages.length;
          interruption = undefined;
          messages.push({
            id: typeof obj.id === 'string' ? obj.id : `wb-u-${i}`,
            role: 'user',
            timestamp: ts,
            text: summaryOnly ? '' : clean,
            images: !summaryOnly && images.length > 0 ? images : undefined,
          });
        } else if (role === 'assistant') {
          const errObj = provider?.error as { message?: unknown } | string | undefined;
          const textParts: string[] = [];
          for (const block of contentArr) {
            if (!block || typeof block !== 'object') continue;
            const b = block as Record<string, unknown>;
            if ((b.type === 'output_text' || b.type === 'text') && typeof b.text === 'string') {
              textParts.push(b.text);
            }
          }
          const text = textParts.join('\n').trim();
          if (errObj) {
            const errMsg =
              typeof errObj === 'string'
                ? errObj
                : typeof errObj.message === 'string'
                  ? errObj.message
                  : text || '原生任务中断';
            if (openUser !== undefined) {
              interruption = {
                userIndex: openUser,
                reason: /interrupted by user/i.test(errMsg) ? '原生任务已中止' : redact(errMsg).slice(0, 240),
              };
            }
            openUser = undefined;
            continue;
          }
          if (!text) continue;
          messages.push({
            id: typeof obj.id === 'string' ? obj.id : `wb-a-${i}`,
            role: 'assistant',
            timestamp: ts,
            text: summaryOnly ? '' : text,
            model: msgModel,
          });
        }
        continue;
      }

      if (type === 'function_call') {
        const name = typeof obj.name === 'string' ? obj.name : 'tool';
        let args: Record<string, unknown> | undefined;
        if (typeof obj.arguments === 'string' && obj.arguments.trim()) {
          try {
            const parsed = JSON.parse(obj.arguments);
            if (parsed && typeof parsed === 'object') args = parsed as Record<string, unknown>;
          } catch {
            args = { raw: obj.arguments.slice(0, 200) };
          }
        } else if (obj.arguments && typeof obj.arguments === 'object') {
          args = obj.arguments as Record<string, unknown>;
        }
        collectWbPaths(args, filesTouched, commandsRun);
        const callId = typeof obj.callId === 'string' ? obj.callId : undefined;
        const tc: CanonicalToolCall = {
          name,
          kind: classifyToolKind(name),
          summary: redact(summarizeToolArgs(name, args)),
          args: summaryOnly ? undefined : args,
          execution: 'pending',
          startedAt: ts,
        };
        if (callId && !summaryOnly) calls.set(callId, tc);

        // If the immediately preceding assistant message had text only (commentary before tools),
        // mark it commentary so displayPage groups commentary + tools + final answer into one turn!
        const prev = messages[messages.length - 1];
        if (prev && prev.role === 'assistant' && !prev.toolCalls?.length) {
          prev.phase = 'commentary';
        }
        if (prev && prev.role === 'assistant' && !prev.text && prev.toolCalls) {
          prev.toolCalls.push(tc);
        } else {
          messages.push({
            id: typeof obj.id === 'string' ? obj.id : `wb-tc-${i}`,
            role: 'assistant',
            timestamp: ts,
            text: '',
            model: replyModel || configuredModel,
            toolCalls: [tc],
          });
        }
        continue;
      }

      if (type === 'function_call_result' && !summaryOnly) {
        const callId = typeof obj.callId === 'string' ? obj.callId : undefined;
        const tc = callId ? calls.get(callId) : undefined;
        if (tc) {
          const status = typeof obj.status === 'string' ? obj.status.toLowerCase() : '';
          const out = obj.output;
          const outText =
            typeof out === 'string'
              ? out
              : out && typeof out === 'object' && typeof (out as { text?: unknown }).text === 'string'
                ? (out as { text: string }).text
                : out;
          const exitFail = typeof outText === 'string' && /Exit Code:\s*[1-9]\d*/.test(outText);
          tc.execution = status === 'error' || status === 'failed' || exitFail ? 'failed' : 'completed';
          attachResult(tc, outText);
        }
      }
    }

    if (messages.length === 0 && userCount === 0) return null;

    if (!workspacePath) {
      workspacePath = decodeWorkBuddyProjectDir(path.basename(path.dirname(filePath)));
    }

    const title =
      (meta?.custom_title && meta.custom_title.trim()) ||
      (meta?.title && meta.title.trim()) ||
      aiTitle ||
      deriveTitle(firstUserText, `WorkBuddy 会话 ${nativeId.slice(0, 8)}`);
    const preview = deriveTitle(lastUserText || firstUserText, '（暂无对话正文）');

    const activeModel = configuredModel || replyModel;
    const summary: CanonicalSessionSummary = {
      uid: `workbuddy:${nativeId}`,
      agent: 'workbuddy',
      nativeId,
      title,
      workspacePath,
      model: activeModel,
      thoughtLevel,
      createdAt,
      updatedAt,
      messageCount: messages.length,
      userMessageCount: userCount,
      preview,
      sourceFilePath: filePath,
      fileSizeBytes: stat.size,
    };

    if (summaryOnly) return { summary };

    let tokenStats: SessionTokenStats | undefined;
    if (sumTotal > 0) {
      const bucket: TokenUsageBucket = {
        inputTokens: sumInput,
        cachedInputTokens: sumCached,
        outputTokens: sumOutput,
        reasoningTokens: sumReasoning || undefined,
        totalTokens: sumTotal,
        requests: requests || undefined,
        lastContextTokens,
        contextWindow,
      };
      tokenStats = { ...bucket, byAgent: { workbuddy: bucket } };
    }

    const activeContext: ActiveContextWindow = {
      wasCompacted: false,
      messages,
      charCount: messages.reduce((acc, m) => acc + m.text.length, 0),
    };

    return {
      summary,
      session: {
        ...summary,
        interruption,
        irVersion: '1.0',
        messages,
        sourceUsage: lastContextTokens ? { tokens: lastContextTokens, window: contextWindow } : undefined,
        tokenStats,
        activeContext,
        filesTouched: [...filesTouched],
        commandsRun: [...commandsRun],
        metadata: {
          sourceFormat: 'workbuddy-jsonl',
          openUser,
          thoughtLevel: meta?.thought_level ?? undefined,
          latestLogBytes: Buffer.byteLength(raw),
        },
      },
    };
  }
}

function collectWbPaths(
  args: Record<string, unknown> | undefined,
  files: Set<string>,
  commands: Set<string>
): void {
  if (!args) return;
  for (const k of ['file_path', 'path', 'Path', 'target_file', 'AbsolutePath']) {
    const v = args[k];
    if (typeof v === 'string' && v.trim()) files.add(v.trim());
  }
  for (const k of ['command', 'cmd', 'CommandLine']) {
    const v = args[k];
    if (typeof v === 'string' && v.trim()) commands.add(v.trim().slice(0, 180));
  }
}
