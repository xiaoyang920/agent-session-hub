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
  | 'claude-code'
  | 'gemini-cli'
  | 'cursor';

export type ChatAgent = 'codex' | 'antigravity';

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

export interface CanonicalToolCall {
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

export interface CanonicalSession extends CanonicalSessionSummary {
  /** Terminal native event, indexed into messages without adding a synthetic reply. */
  interruption?: { userIndex: number; reason: string };
  irVersion: '1.0';
  /** Ordered normalized messages across full session history */
  messages: CanonicalMessage[];
  /** Latest single request usage, never the running total */
  sourceUsage?: { tokens: number; window?: number };
  /** Visible context reconstructed from local records */
  activeContext: ActiveContextWindow;
  /** Deduplicated list of files touched/mentioned by tool calls */
  filesTouched: string[];
  /** Deduplicated list of shell commands executed */
  commandsRun: string[];
  /** Source-specific metadata */
  metadata: Record<string, unknown>;
}

/** Classifies a raw tool name from any agent into a normalized semantic kind. */
export function classifyToolKind(toolName: string): NormalizedToolKind {
  const lower = toolName.toLowerCase();
  if (/(read_file|view_file|cat|open_file|get_file|read$)/.test(lower)) {
    return 'file_read';
  }
  if (/(write_file|edit_file|replace|patch|apply_patch|create_file|str_replace|multi_replace)/.test(lower)) {
    return 'file_write';
  }
  if (/(run_command|shell|bash|exec|terminal|command)/.test(lower)) {
    return 'shell_run';
  }
  if (/(grep|find|search|glob|list_dir|rg|ripgrep)/.test(lower)) {
    return 'search';
  }
  if (/(web|fetch|browse|url|http|browser)/.test(lower)) {
    return 'web';
  }
  if (/(subagent|agent|swarm|task|delegate)/.test(lower)) {
    return 'agent';
  }
  return 'other';
}

/** Builds a clean single-line title from raw user prompt text. */
export function deriveTitle(rawText: string, fallback: string): string {
  const cleaned = rawText
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return fallback;
  return cleaned.length > 90 ? cleaned.slice(0, 90) + '…' : cleaned;
}

/** Summarizes a tool call's arguments into a concise string. */
export function summarizeToolArgs(name: string, args?: Record<string, unknown>): string {
  if (!args) return name;
  const candidateKeys = [
    'Path', 'path', 'file_path', 'filePath', 'AbsolutePath', 'TargetFile',
    'CommandLine', 'command', 'cmd',
    'query', 'Query', 'pattern', 'Pattern',
    'url', 'Url', 'Prompt', 'prompt',
  ];
  for (const key of candidateKeys) {
    const val = args[key];
    if (typeof val === 'string' && val.trim()) {
      const single = val.replace(/\s+/g, ' ').trim();
      return single.length > 140 ? single.slice(0, 140) + '…' : single;
    }
  }
  const keys = Object.keys(args).slice(0, 3);
  return keys.length ? `${name}(${keys.join(', ')})` : name;
}

// Native Apps already have history and paired hooks. Only include explicit user rules.
export function directPrompt(request: string, constraints?: string) {
  return (constraints ? '固定约束\n' + constraints + '\n\n本轮请求\n' : '') + request.trim();
}
