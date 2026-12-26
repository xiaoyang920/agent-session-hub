import { isMirrorTurn, extractCodexContent, isCodexBoilerplate } from '../message-text';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { Decompress, decompress } from 'fzstd';
import { attachResult, readToolCall } from '../tool-records';
import { nativeActions } from '../native-live';
import { NativeTurn } from '../direct-checkpoint';
import {
  deriveTitle,
  type ActiveContextWindow,
  type CanonicalMessage,
  type CanonicalSession,
  type CanonicalSessionSummary,
  type CanonicalToolCall,
  type SessionTokenStats,
  type TokenUsageBucket,
} from '../../shared/ir';
import type { HandoffOptions, HandoffResult } from '../../shared/types';
import { launchInTerminal, shellQuotePosix, shellQuoteWinCmd } from '../launcher';
import { ensureDir, findExecutable, walkFiles, type PlatformPaths } from '../paths';
import { querySqliteReadOnly } from '../sqlite-reader';
import type { SavedHandoffFiles } from '../store';
import type { AgentAdapter, AgentDescriptor } from './base';

interface CodexThreadMeta {
  id: string;
  name?: string | null;
  title?: string | null;
  archived?: number | null;
  cwd?: string | null;
  git_branch?: string | null;
  model?: string | null;
  thread_source?: string | null;
  updated_at_ms?: number | null;
}

interface ParsedRolloutMeta {
  filePath: string;
  nativeId: string;
  isUserThread: boolean;
  workspacePath?: string;
  gitBranch?: string;
  createdAt?: string;
}

export class CodexAdapter implements AgentAdapter {
  readonly descriptor: AgentDescriptor = {
    id: 'codex',
    name: 'OpenAI Codex',
    tagline: '原生 JSONL 双向转换 · 自动过滤内部审批子线程并按会话合并 · 支持 codex resume',
    accentColor: '#10b981',
    continueMode: 'native-session',
    continueLabel: '转入 Codex 续聊',
    continueDescription: '通过中间层 IR 生成原生 Codex 会话文件（rollout-*.jsonl），并拉起 codex resume 直接续聊',
  };

  getStoragePath(paths: PlatformPaths): string {
    return paths.codexSessionsDir;
  }

  isInstalled(paths: PlatformPaths): boolean {
    return fs.existsSync(paths.codexSessionsDir) || findExecutable(['codex']) !== null;
  }

  listSessions(paths: PlatformPaths): CanonicalSessionSummary[] {
    const dbMeta = this.loadStateDbMeta(paths);
    const grouped = this.groupUserRolloutFiles(paths, dbMeta);
    const summaries: CanonicalSessionSummary[] = [];

    for (const [nativeId, files] of grouped.entries()) {
      const meta = dbMeta.get(nativeId);
      // Skip archived threads to match Codex Desktop active list
      if (meta && meta.archived === 1) continue;
      const parsed = this.parseMergedRollouts(nativeId, files, meta, true);
      if (parsed) {
        summaries.push(parsed.summary);
      }
    }
    return summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  readSession(paths: PlatformPaths, nativeId: string): CanonicalSession | null {
    return this.readRollouts(paths, nativeId, false);
  }

  // Older Hub builds recovered async progress only from compacted history.
  // Reproduce that order solely to validate an existing import checkpoint.
  readLegacyProgressOrder(paths: PlatformPaths, nativeId: string): CanonicalSession | null {
    return this.readRollouts(paths, nativeId, true);
  }

  private readRollouts(paths: PlatformPaths, nativeId: string, legacyProgress: boolean) {
    const dbMeta = this.loadStateDbMeta(paths);
    const grouped = this.groupUserRolloutFiles(paths, dbMeta);
    const files = grouped.get(nativeId);
    if (!files || files.length === 0) return null;
    return this.parseMergedRollouts(nativeId, files, dbMeta.get(nativeId), false, legacyProgress)?.session ?? null;
  }

  /**
   * Writer: Converts Canonical IR -> Native Codex rollout JSONL file
   * so `codex resume <newId>` opens it directly as a native Codex session.
   */
  continueSession(
    paths: PlatformPaths,
    session: CanonicalSession,
    artifacts: SavedHandoffFiles,
    options: HandoffOptions
  ): HandoffResult {
    const newId = crypto.randomUUID();
    const now = new Date();
    const yyyy = String(now.getFullYear());
    const mm = String(now.getMonth() + 1).padStart(2, '0');
    const dd = String(now.getDate()).padStart(2, '0');
    const tsSlug = now.toISOString().replace(/[:.]/g, '-').slice(0, 19);

    const outDir = path.join(paths.codexSessionsDir, yyyy, mm, dd);
    ensureDir(outDir);
    const outFile = path.join(outDir, `rollout-${tsSlug}-${newId}.jsonl`);

    const cwd = options.workspaceOverride || session.workspacePath || paths.home;
    const records: Record<string, unknown>[] = [];
    let ordinal = 0;

    records.push({
      ordinal: ordinal++,
      timestamp: now.toISOString(),
      type: 'session_meta',
      payload: {
        id: newId,
        session_id: newId,
        timestamp: now.toISOString(),
        cwd,
        originator: 'agent-session-hub',
        cli_version: '0.1.0',
        source: 'cli',
        thread_source: 'user',
        model_provider: 'openai',
        git: session.gitBranch ? { branch: session.gitBranch } : undefined,
      },
    });


    for (const turn of artifacts.turns) {
      records.push({
        ordinal: ordinal++,
        timestamp: turn.timestamp || now.toISOString(),
        type: 'response_item',
        payload: {
          type: 'message',
          role: turn.role,
          status: turn.role === 'assistant' ? 'completed' : undefined,
          content: [{ type: turn.role === 'user' ? 'input_text' : 'output_text', text: turn.text }],
        },
      });
    }

    fs.writeFileSync(outFile, records.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf-8');

    const codexBin = findExecutable(['codex']);
    const launchCmd = codexBin
      ? `${process.platform === 'win32' ? shellQuoteWinCmd(codexBin) : shellQuotePosix(codexBin)} resume ${newId}`
      : `codex resume ${newId}`;

    let launched = false;
    if (options.autoLaunch !== false) {
      launched = launchInTerminal(launchCmd, cwd, paths.hubDataDir);
    }

    return {
      success: true,
      sourceUid: session.uid,
      targetAgent: 'codex',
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
        ? `已生成原生 Codex 会话 (${newId.slice(0, 8)}…) 并拉起终端执行 codex resume`
        : `已生成原生 Codex 会话文件，可在终端运行：${launchCmd}`,
    };
  }

  private loadStateDbMeta(paths: PlatformPaths): Map<string, CodexThreadMeta> {
    const map = new Map<string, CodexThreadMeta>();
    const rows = querySqliteReadOnly<CodexThreadMeta>(
      paths.codexStateDbPath,
      'SELECT id, name, title, archived, cwd, git_branch, model, thread_source, updated_at_ms FROM threads'
    );
    for (const r of rows) {
      if (typeof r.id === 'string' && r.id) {
        map.set(r.id, r);
      }
    }
    return map;
  }

  /**
   * Scans `~/.codex/sessions`, filters out internal subagents/guardian-review threads,
   * and groups multi-window rollout files sharing the same `session_meta.id` into a single thread.
   */
  private groupUserRolloutFiles(
    paths: PlatformPaths,
    dbMeta: Map<string, CodexThreadMeta>
  ): Map<string, string[]> {
    const allFiles = walkFiles(paths.codexSessionsDir, (f) => f.endsWith('.jsonl') || f.endsWith('.jsonl.zst'), 5).sort();
    const groups = new Map<string, string[]>();

    for (const filePath of allFiles) {
      const header = this.readRolloutHeader(filePath);
      if (!header || !header.isUserThread) continue;
      const meta = dbMeta.get(header.nativeId);
      if (meta && meta.thread_source && meta.thread_source !== 'user') continue;
      const list = groups.get(header.nativeId) || [];
      list.push(filePath);
      groups.set(header.nativeId, list);
    }
    return groups;
  }

  private readRolloutHeader(filePath: string): ParsedRolloutMeta | null {
    let fd: number;
    try {
      fd = fs.openSync(filePath, 'r');
    } catch {
      return null;
    }
    try {
      // Read first 64KB to capture the first line (session_meta)
      const buf = Buffer.alloc(65536);
      const bytesRead = fs.readSync(fd, buf, 0, buf.length, null);
      let chunk = buf.toString('utf-8', 0, bytesRead);
      if (filePath.endsWith('.zst')) {
        chunk = '';
        const decoder = new Decompress(data => { chunk += Buffer.from(data).toString('utf8'); });
        let size = bytesRead;
        while (size && !chunk.includes('\n') && chunk.length < 1_048_576) {
          decoder.push(Buffer.from(buf.subarray(0, size)));
          size = fs.readSync(fd, buf, 0, buf.length, null);
        }
      }
      const nl = chunk.indexOf('\n');
      const firstLine = (nl >= 0 ? chunk.slice(0, nl) : chunk).trim();
      if (!firstLine) return null;

      const obj = JSON.parse(firstLine) as Record<string, unknown>;
      if (obj.type !== 'session_meta' || !obj.payload || typeof obj.payload !== 'object') {
        return {
          filePath,
          nativeId: extractIdFromFilename(filePath),
          isUserThread: true,
        };
      }
      const p = obj.payload as Record<string, unknown>;
      const nativeId =
        typeof p.id === 'string'
          ? p.id
          : typeof p.session_id === 'string'
            ? p.session_id
            : extractIdFromFilename(filePath);

      const hasParent = Boolean(p.parent_thread_id);
      const threadSource = typeof p.thread_source === 'string' ? p.thread_source : undefined;
      const isSubagentSource =
        p.source !== null && typeof p.source === 'object' && 'subagent' in (p.source as Record<string, unknown>);

      // Only keep real top-level user conversations (filter out guardian_review / subagents)
      const isUserThread =
        !hasParent && !isSubagentSource && (!threadSource || threadSource === 'user');

      return {
        filePath,
        nativeId,
        isUserThread,
        workspacePath: typeof p.cwd === 'string' ? p.cwd : undefined,
        gitBranch:
          p.git && typeof p.git === 'object' && typeof (p.git as Record<string, unknown>).branch === 'string'
            ? String((p.git as Record<string, unknown>).branch)
            : undefined,
        createdAt: typeof p.timestamp === 'string' ? p.timestamp : undefined,
      };
    } catch {
      return null;
    } finally {
      fs.closeSync(fd);
    }
  }

  private parseMergedRollouts(
    nativeId: string,
    filePaths: string[],
    dbMeta: CodexThreadMeta | undefined,
    summaryOnly: boolean,
    legacyProgress = false
  ): { summary: CanonicalSessionSummary; session?: CanonicalSession } | null {
    let workspacePath = dbMeta?.cwd || undefined;
    let gitBranch = dbMeta?.git_branch || undefined;
    let model = dbMeta?.model || undefined;
    let createdAt = '';
    let updatedAt = '';
    let totalBytes = 0;
    let latestLogBytes = 0;

    const messages: CanonicalMessage[] = [];
    const seenMessageIds = new Set<string>();
    const filesTouched = new Set<string>();
    const commandsRun = new Set<string>();
    let firstRealUserText = '';
    let lastUserText = '';
    let userCount = 0;
    let wasCompacted = false;
    let lastCompactMsgIdx = 0;
    let lastCompactSummary: string | undefined;
    let sourceUsage: CanonicalSession['sourceUsage'];
    let bestTotals: { input: number; cached: number; output: number; reasoning: number; total: number } | undefined;
    let tokenRequests = 0;
    const recordTotals = (u?: {
      input_tokens?: number; cached_input_tokens?: number; output_tokens?: number;
      reasoning_output_tokens?: number; total_tokens?: number;
    } | null) => {
      if (!u || typeof u.input_tokens !== 'number' || typeof u.output_tokens !== 'number') return;
      const total = typeof u.total_tokens === 'number' && u.total_tokens > 0
        ? u.total_tokens : u.input_tokens + u.output_tokens;
      if (!bestTotals || total >= bestTotals.total) {
        bestTotals = {
          input: u.input_tokens,
          cached: typeof u.cached_input_tokens === 'number' ? Math.min(u.cached_input_tokens, u.input_tokens) : 0,
          output: u.output_tokens,
          reasoning: typeof u.reasoning_output_tokens === 'number' ? u.reasoning_output_tokens : 0,
          total,
        };
      }
    };
    const calls = new Map<string, CanonicalToolCall>();
    let currentCall: CanonicalToolCall | undefined;
    const historyKeys = new Set<string>();
    let unreadable = 0;
    let unreadableLines = 0;

    const turn = new NativeTurn();
    for (const filePath of filePaths) {
      let stat: fs.Stats;
      let raw: Buffer;
      try {
        stat = fs.statSync(filePath);
        raw = fs.readFileSync(filePath);
        if (filePath === filePaths.at(-1)) latestLogBytes = raw.length;
        if (filePath.endsWith('.zst')) {
          const data = decompress(raw);
          raw = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
        }
      } catch {
        unreadable++;
        continue;
      }
      totalBytes += stat.size;
      if (!createdAt || stat.birthtime.toISOString() < createdAt) {
        createdAt = stat.birthtime.toISOString();
      }
      if (!updatedAt || stat.mtime.toISOString() > updatedAt) {
        updatedAt = stat.mtime.toISOString();
      }

      // Decode one line at a time so a short text excerpt cannot retain an entire rollout.
      let mirrored = false;
      let offset = 0;
      for (let i = 0; offset < raw.length; i++) {
        const nl = raw.indexOf(10, offset);
        const line = raw.toString('utf8', offset, nl < 0 ? raw.length : nl).trim();
        offset = nl < 0 ? raw.length : nl + 1;
        if (!line) continue;
        let obj: Record<string, unknown>;
        try {
          obj = JSON.parse(line);
        } catch {
          unreadableLines++;
          continue;
        }

        const ts = typeof obj.timestamp === 'string' ? obj.timestamp : undefined;
        if (ts && (!createdAt || ts < createdAt)) createdAt = ts;
        if (ts && (!updatedAt || ts > updatedAt)) updatedAt = ts;

        const type = obj.type;
        const payload = obj.payload as Record<string, unknown> | undefined;
        if (!payload || typeof payload !== 'object') continue;

        if (type === 'event_msg' && payload.type === 'task_started') mirrored = isMirrorTurn(payload.turn_id);
        if (!summaryOnly && type === 'event_msg' && !mirrored) turn.codex(payload);
        if (type === 'event_msg' && payload.type === 'task_complete') mirrored = false;
        if (type === 'event_msg' && ['task_started', 'task_complete', 'turn_aborted'].includes(String(payload.type))) currentCall = undefined;
        if (!summaryOnly && !mirrored && type === 'event_msg' && payload.type === 'item_completed') {
          const item = payload.item as { id?: string } | undefined;
          const tool = (item?.id && calls.get(item.id)) || currentCall;
          if (tool) {
            const actions = nativeActions(item);
            if (actions.length) (tool.actions ??= []).push(...actions);
          }
        }
        if (type === 'compacted') {
          wasCompacted = true;
          for (const m of recoverHistory(payload, seenMessageIds, historyKeys)) {
            messages.push(summaryOnly ? { ...m, text: '', images: undefined } : m);
            if (m.role === 'user') {
              userCount++;
              if (!firstRealUserText) firstRealUserText = m.text;
              if (m.text) lastUserText = m.text;
            }
          }
          lastCompactMsgIdx = messages.length;
          if (!summaryOnly) {
            const plainMsg = typeof payload.message === 'string' && payload.message.trim() ? payload.message.trim() : '';
            lastCompactSummary = plainMsg || undefined;
          }
        } else if (type === 'session_meta') {
          if (!workspacePath && typeof payload.cwd === 'string') workspacePath = payload.cwd;
          const git = payload.git as Record<string, unknown> | undefined;
          if (!gitBranch && git && typeof git.branch === 'string') gitBranch = git.branch;
        } else if (type === 'turn_context') {
          if (typeof payload.model === 'string') model = payload.model;
          if (!workspacePath && typeof payload.cwd === 'string') workspacePath = payload.cwd;
        } else if (type === 'event_msg' && payload.type === 'token_count') {
          const info = payload.info as {
            last_token_usage?: { total_tokens?: number };
            total_token_usage?: { input_tokens?: number; cached_input_tokens?: number; output_tokens?: number; reasoning_output_tokens?: number; total_tokens?: number };
            model_context_window?: number;
          } | null;
          const tokens = info?.last_token_usage?.total_tokens;
          if (typeof tokens === 'number' && tokens > 0) sourceUsage = { tokens, window: info?.model_context_window };
          recordTotals(info?.total_token_usage);
        } else if (type === 'token_usage_record') {
          const usage = payload.usage as { total_tokens?: number } | undefined;
          if (typeof usage?.total_tokens === 'number' && usage.total_tokens > 0) {
            sourceUsage = { tokens: usage.total_tokens, window: sourceUsage?.window };
            tokenRequests++;
          }
          recordTotals(payload.thread_token_usage as Parameters<typeof recordTotals>[0]);
          if (!model && typeof payload.model === 'string') model = payload.model;
        } else if (type === 'response_item') {
          const pType = payload.type;
          // Codex retains user-facing async updates as assistant messages with
          // the original call ID. Read them at the call site to keep their time
          // and prevent compaction from appending them as new replies.
          const update = legacyProgress ? undefined : asyncUpdate(payload);
          if (pType === 'message' || update) {
            const role = update ? 'assistant' : payload.role;
            if (role !== 'user' && role !== 'assistant') continue;
            const { text, images } = extractCodexContent(update || payload.content, summaryOnly);
            if (!text && images.length === 0) continue;
            if (role === 'user' && text && isCodexBoilerplate(text)) continue;

            const msgId = typeof payload.id === 'string' ? payload.id : undefined;
            if (msgId && seenMessageIds.has(msgId)) continue;
            if (msgId) seenMessageIds.add(msgId);
            if (text) historyKeys.add(historyKey(role, text));

            if (role === 'user') {
              if (!mirrored) turn.user(messages.length);
              userCount++;
              if (!firstRealUserText && text) firstRealUserText = text;
              if (text) lastUserText = text;
            }
            if (!summaryOnly) {
              messages.push({
                ...(mirrored && { mirrored: true }),
                id: msgId || `codex-${filePaths.indexOf(filePath)}-${i}`,
                role,
                timestamp: ts,
                text,
                phase: update ? 'commentary' : typeof payload.phase === 'string' ? payload.phase : undefined,
                images: images.length > 0 ? images : undefined,
                model: role === 'assistant' ? model : undefined,
              });
            } else {
              messages.push({ id: `s-${i}`, role, text: '' });
            }
          } else if (!summaryOnly && (pType === 'function_call' || pType === 'custom_tool_call')) {
            const tc = readToolCall(payload, filesTouched, commandsRun);
            currentCall = tc;
            tc.execution = 'pending';
            tc.startedAt = ts;
            if (typeof payload.call_id === 'string') calls.set(payload.call_id, tc);
            const prev = messages[messages.length - 1];
            if (messages.length > lastCompactMsgIdx && prev?.role === 'assistant') {
              prev.toolCalls = prev.toolCalls || [];
              prev.toolCalls.push(tc);
            } else {
              messages.push({
                id: `codex-tool-${filePaths.indexOf(filePath)}-${i}`,
                role: 'assistant',
                timestamp: ts,
                text: '',
                toolCalls: [tc],
              });
            }
          } else if (!summaryOnly && (pType === 'function_call_output' || pType === 'custom_tool_call_output')) {
            const tool = typeof payload.call_id === 'string' && calls.get(payload.call_id);
            if (tool) {
              attachResult(tool, payload.output);
              tool.execution = tool.actions?.some(a => a.failed) || payload.is_error ||
                /^(?:Process exited with code|exit code:) -?[1-9]/im.test(tool.resultPreview ?? '') ? 'failed' : 'completed';
              if (currentCall === tool) currentCall = undefined;
            }
          }
        } else if (type === 'event_msg' && payload.type === 'task_complete') {
          const lastMsg = typeof payload.last_agent_message === 'string' ? payload.last_agent_message : '';
          if (lastMsg && !summaryOnly) {
            const prev = messages[messages.length - 1];
            if (!prev || prev.role !== 'assistant' || prev.text !== lastMsg) {
              historyKeys.add(historyKey('assistant', lastMsg));
              messages.push({
                id: `codex-complete-${filePaths.indexOf(filePath)}-${i}`,
                role: 'assistant',
                timestamp: ts,
                text: lastMsg,
                model,
              });
            }
          }
        }
      }
    }

    if (messages.length === 0) return null;

    if (dbMeta?.updated_at_ms && Number.isFinite(dbMeta.updated_at_ms)) {
      const dbIso = new Date(dbMeta.updated_at_ms).toISOString();
      if (dbIso > updatedAt) updatedAt = dbIso;
    }

    // Prefer Codex Desktop's exact human-visible thread name (`state_5.sqlite -> name`)
    const preferredTitle =
      (dbMeta?.name && dbMeta.name.trim()) ||
      deriveTitle(firstRealUserText || dbMeta?.title || '', `Codex 会话 ${nativeId.slice(0, 8)}`);

    const latestFilePath = filePaths[filePaths.length - 1];
    const summary: CanonicalSessionSummary = {
      uid: `codex:${nativeId}`,
      agent: 'codex',
      nativeId,
      title: preferredTitle,
      workspacePath,
      gitBranch,
      model,
      createdAt: createdAt || new Date().toISOString(),
      updatedAt: updatedAt || new Date().toISOString(),
      messageCount: messages.length,
      userMessageCount: userCount,
      preview: deriveTitle(lastUserText || firstRealUserText, '（暂无对话正文）'),
      sourceFilePath: latestFilePath,
      fileSizeBytes: totalBytes,
    };

    if (summaryOnly) return { summary };

    const activeMsgs = wasCompacted ? messages.slice(lastCompactMsgIdx) : messages;
    const activeChars =
      (lastCompactSummary?.length || 0) + activeMsgs.reduce((acc, m) => acc + m.text.length, 0);
    const activeContext: ActiveContextWindow = {
      wasCompacted,
      compactionSummary: lastCompactSummary,
      encryptedCompactionNote: wasCompacted
        ? 'Codex 曾压缩历史。接力仅使用可读记录，无法恢复加密内容。'
        : undefined,
      messages: activeMsgs,
      charCount: activeChars,
    };

    let tokenStats: SessionTokenStats | undefined;
    if (bestTotals && bestTotals.total > 0) {
      const bucket: TokenUsageBucket = {
        inputTokens: bestTotals.input,
        cachedInputTokens: bestTotals.cached,
        outputTokens: bestTotals.output,
        reasoningTokens: bestTotals.reasoning || undefined,
        totalTokens: bestTotals.total,
        requests: tokenRequests || undefined,
        lastContextTokens: sourceUsage?.tokens,
        contextWindow: sourceUsage?.window,
      };
      tokenStats = { ...bucket, byAgent: { codex: bucket } };
    }

    return {
      summary,
      session: {
        ...summary,
        interruption: turn.interruption,
        irVersion: '1.0',
        messages,
        activeContext,
        sourceUsage,
        tokenStats,
        filesTouched: [...filesTouched],
        commandsRun: [...commandsRun],
        metadata: {
          sourceFormat: 'codex-rollout-jsonl', latestLogBytes, openUser: turn.openUser,
          rolloutFileCount: filePaths.length - unreadable,
          unreadable,
          unreadableLines,
        },
      },
    };
  }
}

function asyncUpdate(p: Record<string, unknown>): string | undefined {
  if (p.type !== 'function_call' || p.name !== 'send_message_to_user_async' ||
      p.status !== 'completed' || typeof p.arguments !== 'string') return;
  try {
    const args = JSON.parse(p.arguments);
    if (typeof args?.message === 'string') return args.message.trim();
  } catch { /* Malformed calls remain ordinary tool records. */ }
}

function extractIdFromFilename(filePath: string): string {
  const base = path.basename(filePath, '.jsonl');
  const uuidMatch = base.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
  return uuidMatch ? uuidMatch[0] : base;
}

function historyKey(role: string, text: string) {
  return role + ':' + text.replace(/\s+/g, ' ').trim();
}

// A standalone compacted window may be all that remains of an earlier session.
// Prefer original records, then ordered retained text, with replacement images by id.
function recoverHistory(payload: Record<string, unknown>, ids: Set<string>, keys: Set<string>): CanonicalMessage[] {
  const recovered: CanonicalMessage[] = [];
  const retained = payload.retained_context as Record<string, unknown> | undefined;
  const replacement = Array.isArray(payload.replacement_history) ? payload.replacement_history : [];
  const byId = new Map(replacement.filter(m => m?.id).map(m => [m.id, m]));
  const rows = (['user', 'assistant'] as const).flatMap(role => {
    const list = retained?.[role + '_messages'];
    return Array.isArray(list) ? list.map(m => ({ role, m })) : [];
  });
  function add(role: 'user' | 'assistant', id: unknown, content: unknown, phase?: string) {
    if (typeof id === 'string' && ids.has(id)) return;
    const { text, images } = extractCodexContent(content, false);
    const key = historyKey(role, text);
    if ((!text && !images.length) || (text && isCodexBoilerplate(text))) return;
    if (!images.length && keys.has(key) && typeof id !== 'string') return;
    const msgId = typeof id === 'string' ? id : 'retained-' + ids.size;
    ids.add(msgId);
    if (text) keys.add(key);
    recovered.push({ id: msgId, role, text, phase, images: images.length ? images : undefined });
  }
  for (const { role, m } of rows.sort((a, b) => (a.m?.order ?? 0) - (b.m?.order ?? 0))) {
    const original = byId.get(m?.message_id);
    add(role, m?.message_id, original?.content ?? m?.text ?? m?.message ?? m?.content ?? m, m?.phase);
  }
  for (const m of replacement) {
    if (m?.role === 'user' || m?.role === 'assistant') add(m.role, m.id, m.content, m.phase);
  }
  return recovered;
}
