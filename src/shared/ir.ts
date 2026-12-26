/**
 * Canonical Session Intermediate Representation (IR) — v1
 *
 * The universal intermediate layer ("FFmpeg for AI Coding Agents").
 * Every agent adapter converts its native storage format into this IR (Reader)
 * and converts this IR into its target format or handoff target (Writer).
 */

export type AgentId =
  | 'codex'
  | 'antigravity'
  | 'workbuddy'
  | 'claude-code'
  | 'gemini-cli'
  | 'cursor';

export type ChatAgent = 'codex' | 'antigravity';
export type DesktopAgent = ChatAgent | 'workbuddy';
export type BridgeAgent = DesktopAgent;

export type RunStatus = 'completed' | 'stopped' | 'failed' | 'interrupted';
export interface RunFacts {
  id: string;
  agent: ChatAgent;
  status: RunStatus;
  error?: string;
  trace?: string;
  tools: number;
  writes: string[];
  git?: string[];
  lastTest?: string;
}

export const runLabels: Record<RunStatus, string> = {
  completed: '已完成', stopped: '已停止', failed: '执行失败', interrupted: '意外中断',
};

export interface SharedChat {
  toolRevision?: number;
  constraints?: string;
  lastRun?: RunFacts;
  lastTest?: string;
  sourceUid?: string;
  /** Additional native logs explicitly followed in the Hub timeline. */
  followed?: string[];
  selected: ChatAgent;
  bindings: Partial<Record<ChatAgent, { nativeId: string; through: number }>>;
  baseCount: number;
  count: number;
  warning?: string;
}

export type CanonicalRole = 'user' | 'assistant' | 'system' | 'tool';

export type NormalizedToolKind =
  | 'file_read'
  | 'file_write'
  | 'shell_run'
  | 'search'
  | 'web'
  | 'agent'
  | 'other';

export interface NativeAction {
  kind: NormalizedToolKind;
  summary: string;
  exitCode?: number;
  failed?: boolean;
}

export interface CanonicalToolCall {
  /** A command may start long after the progress message that owns it. */
  startedAt?: string;
  /** Public native events inside a single tool wrapper, for display only. */
  actions?: NativeAction[];
  execution?: 'pending' | 'running' | 'completed' | 'failed';
  /** Native tool name from source agent (e.g. run_command, Bash, edit_file) */
  name: string;
  /** Normalized semantic category so any target agent understands what happened */
  kind: NormalizedToolKind;
  /** Concise human/LLM-readable summary (e.g. file path or command) */
  summary: string;
  /** Structured arguments (trimmed for safety/size) */
  args?: Record<string, unknown>;
  /** Optional truncated tool result */
  resultPreview?: string;
}

export interface CanonicalMessage {
  id: string;
  role: CanonicalRole;
  timestamp?: string;
  phase?: string;
  authorAgent?: AgentId;
  nativeOrigin?: string;
  nativeMessageId?: string;
  toolRevision?: number;
  mirrored?: boolean;
  run?: RunFacts;
  /** Primary visible text content */
  text: string;
  /** Optional model name used for this turn */
  model?: string;
  /** Optional inline image data URLs attached to user message */
  images?: string[];
  /** Normalized tool invocations attached to this turn */
  toolCalls?: CanonicalToolCall[];
  /** Optional token usage metadata */
  tokens?: {
    input?: number;
    output?: number;
    cacheRead?: number;
  };
}

export interface CanonicalSessionSummary {
  shared?: SharedChat;
  /** Global unique ID in Hub: `${agent}:${nativeId}` */
  uid: string;
  /** Source agent identifier */
  agent: AgentId;
  /** Native session/conversation ID in the source agent */
  nativeId: string;
  /** Human-readable title (first meaningful user prompt or native title) */
  title: string;
  /** Associated project/workspace root path if known */
  workspacePath?: string;
  /** Git branch if recorded */
  gitBranch?: string;
  /** Primary model observed in this session */
  model?: string;
  /** Optional configured reasoning / thinking effort (e.g. WorkBuddy thought_level) */
  thoughtLevel?: string;
  /** ISO-8601 timestamps */
  createdAt: string;
  updatedAt: string;
  /** Turn/message counters */
  messageCount: number;
  userMessageCount: number;
  /** Preview snippet from first or last user message */
  preview: string;
  /** Absolute path to the primary native source file on disk */
  sourceFilePath: string;
  /** File size in bytes */
  fileSizeBytes: number;
}

export interface ActiveContextWindow {
  /** Whether the source agent had compacted earlier history */
  wasCompacted: boolean;
  /** Plaintext compaction summary from source agent (e.g. Antigravity CHECKPOINT) */
  compactionSummary?: string;
  /** Note when source agent uses opaque/encrypted compaction (e.g. OpenAI Codex encrypted_content) */
  encryptedCompactionNote?: string;
  /** Visible active messages since the last compaction point (or all messages if never compacted) */
  messages: CanonicalMessage[];
  /** Approximate pure-text character count of this active context window */
  charCount: number;
}

export interface TokenUsageBucket {
  /** Total input tokens (cached + uncached) */
  inputTokens: number;
  /** Input tokens served from prompt cache */
  cachedInputTokens: number;
  /** Output tokens (including reasoning when reported together) */
  outputTokens: number;
  /** Reasoning/thinking output tokens when separately reported */
  reasoningTokens?: number;
  /** Total tokens = inputTokens + outputTokens */
  totalTokens: number;
  /** Number of model requests counted, if known */
  requests?: number;
  /** Latest single-request context tokens & window */
  lastContextTokens?: number;
  contextWindow?: number;
}

export interface SessionTokenStats extends TokenUsageBucket {
  /** Per-agent breakdown (used in unified multi-agent sessions) */
  byAgent?: Partial<Record<AgentId, TokenUsageBucket>>;
}

export interface CanonicalSession extends CanonicalSessionSummary {
  /** Terminal native event, indexed into messages without adding a synthetic reply. */
  interruption?: { userIndex: number; reason: string };
  irVersion: '1.0';
  /** Ordered normalized messages across full session history */
  messages: CanonicalMessage[];
  /** Latest single request usage, never the running total */
  sourceUsage?: { tokens: number; window?: number };
  /** Cumulative session token consumption & cache-hit statistics */
  tokenStats?: SessionTokenStats;
  /** Visible context reconstructed from local records */
  activeContext: ActiveContextWindow;
  /** Deduplicated list of files touched/mentioned by tool calls */
  filesTouched: string[];
  /** Deduplicated list of shell commands executed */
  commandsRun: string[];
  /** Source-specific metadata */
  metadata: Record<string, unknown>;
}

export { classifyToolKind, summarizeToolArgs } from '../core/tool-summary';

/** Builds a clean single-line title from raw user prompt text. */
export function deriveTitle(rawText: string, fallback: string): string {
  const cleaned = rawText
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return fallback;
  return cleaned.length > 90 ? cleaned.slice(0, 90) + '…' : cleaned;
}

// Native Apps already have history and paired hooks. Only include explicit user rules.
export function directPrompt(request: string, constraints?: string) {
  return (constraints ? '固定约束\n' + constraints + '\n\n本轮请求\n' : '') + request.trim();
}
