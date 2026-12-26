import type { AgentId, ChatAgent, DesktopAgent, SharedChat, CanonicalMessage, CanonicalSession, CanonicalSessionSummary, SessionTokenStats } from './ir';

export type ContinueMode = 'native-session' | 'api-handoff' | 'prompt-handoff';

export interface AgentInfo {
  id: AgentId;
  name: string;
  tagline: string;
  accentColor: string;
  installed: boolean;
  sessionCount: number;
  storagePath: string;
  continueMode: ContinueMode;
  continueLabel: string;
  continueDescription: string;
}

export type TransferMode = 'smart' | 'active-context' | 'full-history' | 'recent-turns';

export interface HandoffOptions {
  /** Target agent to continue the session in */
  targetAgent: AgentId;
  /** Smart by default. Other modes use the active window, history archive or recent messages. */
  transferMode?: TransferMode;
  /** Used only when transferMode === 'recent-turns' */
  recentTurns?: number;
  /** Optional custom instruction appended for the target agent */
  extraInstruction?: string;
  /** Whether to immediately launch the target app / terminal after conversion */
  autoLaunch?: boolean;
  /** Prefer launching desktop GUI app or terminal CLI when target supports both */
  launchTarget?: 'desktop' | 'cli';
  /** Optional override workspace directory */
  workspaceOverride?: string;
}

export interface HandoffResult {
  success: boolean;
  sourceUid: string;
  targetAgent: AgentId;
  mode: ContinueMode;
  /** Newly created native session ID if target supports native session writing */
  createdSessionId?: string;
  /** Newly written native session file path if applicable */
  createdSessionPath?: string;
  /** Normalized IR JSON path saved in ~/.agent-session-hub */
  irArchivePath: string;
  /** Full Markdown transcript path saved in ~/.agent-session-hub */
  markdownArchivePath: string;
  /** Ready-to-use handoff prompt (also copied to clipboard when applicable) */
  handoffPrompt: string;
  /** Optional concise file-reference prompt (3 lines pointing to the saved handoff file) */
  shortPrompt?: string;
  /** Optional custom URI deep link (e.g. antigravity://open?prompt=...) */
  deepLinkUrl?: string;
  /** Command that can be run in terminal (e.g. codex resume <id> or agy -i ...) */
  launchCommand?: string;
  /** Working directory for launchCommand */
  launchCwd?: string;
  /** Human-readable status summary */
  message: string;
  launched: boolean;
}

export interface DirectStatus {
  installed: boolean;
  online: boolean;
  codex: boolean;
  modelSelection: boolean;
}

export interface DirectModel { id: string; label: string }

export interface AppDelivery {
  id: string;
  linkId: string;
  target: string;
  agent: ChatAgent;
  created: number;
  request: string;
  prompt: string;
  model?: string;
  state: 'sending' | 'queued' | 'seen' | 'unknown';
  issue?: string;
  observed?: boolean;
  userIndex?: number;
}

export interface DirectCheckpoint {
  id: string;
  linkId: string;
  agent: ChatAgent;
  target: string;
  request: string;
  reason: string;
  details: string;
  inherited?: string;
  git?: string;
}

export interface PendingAction {
  kind: 'question' | 'permission' | 'command';
  since: number;
  title: string;
  command?: string;
  options?: string[];
}

export interface NativeLive {
  agent: DesktopAgent;
  wait?: PendingAction;
  started: number;
  updated: number;
  tools: number;
  pending: number;
  action?: string;
}

export interface AttachedImage {
  path: string;
  name: string;
  mime: string;
  size: number;
  previewUrl: string;
}

export interface NativeSessionUpdate {
  changed: boolean;
  stamp: string;
  session?: CanonicalSession;
  live?: NativeLive;
}

export interface ChatUpdate {
  live?: NativeLive[];
  toolUpdates?: Pick<CanonicalMessage, 'id' | 'toolCalls'>[];
  direct?: AppDelivery;
  checkpoint?: DirectCheckpoint;
  desktop?: DesktopAgent;
  uid: string;
  shared: SharedChat;
  tokenStats?: SessionTokenStats;
  offset: number;
  messages: CanonicalMessage[];
  running?: { agent: ChatAgent; request: string; preview: string; tools?: number; stopping?: boolean };
  failure?: { request: string; error: string; runId?: string };
}

export interface PanelMessage {
  agent: DesktopAgent;
  id: string;
  role: 'user' | 'assistant';
  timestamp?: string;
  text: string;
  progress?: boolean;
  images?: string[];
}

export interface HistoryPanelData {
  project: string;
  rows: PanelMessage[];
}

export interface PeerSyncStatus {
  seen?: string; injected?: string; error?: string; batch?: string; count?: number;
  recorded?: boolean; replied?: boolean; pending?: number; trace?: string;
}

export interface AppLink {
  id: string;
  thread: string;
  workspace: string;
  codex: { id: string; title: string };
  antigravity: { id: string; title: string };
  workbuddy?: { id: string; title: string };
}

export interface AppLinkStatus extends AppLink {
  status: Record<ChatAgent, PeerSyncStatus> & {
    workbuddy?: PeerSyncStatus;
  };
}

export interface HubOverview {
  appLinks: AppLinkStatus[];
  chatAgents: ChatAgent[];
  platform: NodeJS.Platform;
  hubDataDir: string;
  mcpServerEntryPath: string;
  agents: AgentInfo[];
  sessions: CanonicalSessionSummary[];
  workspaces: string[];
  indexedAt: string;
}

export interface LocalFilePreview {
  path: string;
  fileName: string;
  isMarkdown: boolean;
  content: string;
  truncated: boolean;
}

export interface NativeCopyRequest {
  uids: string[];
  target: ChatAgent;
}

export interface NativeCopyPreview {
  version: string;
  count: number;
  chars: number;
  turns: number;
  images: number;
  omitted: number;
  overlap: number;
  existing?: string;
  added?: number;
  blocked?: string;
  sample: { role: 'user' | 'assistant'; text: string }[];
}

export interface SessionHubApi {
  previewNativeCopy: (request: NativeCopyRequest) => Promise<NativeCopyPreview>;
  createNativeCopy: (request: NativeCopyRequest, version: string) => Promise<string>;
  openNativeCopy: (target: ChatAgent, id: string) => Promise<void>;
  panelUrl: (id: string) => Promise<string>;
  listAppLinks: () => Promise<AppLinkStatus[]>;
  linkApps: (codex: string, antigravity: string, thread?: string) => Promise<AppLinkStatus[]>;
  unlinkApps: (id: string) => Promise<AppLinkStatus[]>;
  linkWorkBuddy: (linkId: string, workbuddyUid: string) => Promise<AppLinkStatus[]>;
  unlinkWorkBuddy: (linkId: string) => Promise<AppLinkStatus[]>;
  openDesktopApp: (agent: DesktopAgent) => Promise<boolean>;
  followSource: (thread: string, uid: string, enabled: boolean) => Promise<void>;
  createChat: (sourceUid?: string) => Promise<CanonicalSessionSummary | null>;
  syncChat: (uid: string, offset: number, toolRevision?: number) => Promise<ChatUpdate>;
  directStatus: () => Promise<DirectStatus>;
  directModels: (refresh?: boolean) => Promise<DirectModel[]>;
  installDirect: () => Promise<void>;
  sendDirect: (uid: string, linkId: string, agent: ChatAgent, request: string, offset: number, model?: string, images?: string[]) => Promise<ChatUpdate>;
  dismissDirect: (uid: string, id: string) => Promise<void>;
  clearFailure: (uid: string) => Promise<void>;
  openDirect: (uid: string, linkId: string, agent: ChatAgent) => Promise<void>;
  openDesktopChat: (uid: string, agent: DesktopAgent, text: string, images?: string[]) => Promise<boolean>;
  cancelDesktopChat: (uid: string) => Promise<void>;
  previewChat: (uid: string, agent: DesktopAgent, text: string, desktop?: boolean, images?: string[]) => Promise<string>;
  sendChat: (uid: string, agent: ChatAgent, request: string, offset: number, reset?: boolean, images?: string[]) => Promise<ChatUpdate>;
  saveAttachment: (uid: string, name: string, dataUrl: string) => Promise<AttachedImage>;
  pickImages: (uid: string) => Promise<AttachedImage[]>;
  readImage: (filePath: string) => Promise<string | null>;
  saveConstraints: (uid: string, text: string) => Promise<void>;
  stopChat: (uid: string) => Promise<void>;
  getOverview: (forceRefresh?: boolean) => Promise<HubOverview>;
  getSession: (uid: string) => Promise<CanonicalSession | null>;
  syncNative: (uid: string, stamp?: string) => Promise<NativeSessionUpdate | null>;
  searchSessions: (query: string, agent?: AgentId | 'all', workspace?: string) => Promise<CanonicalSessionSummary[]>;
  continueInAgent: (uid: string, options: HandoffOptions) => Promise<HandoffResult>;
  exportSessionIr: (uid: string) => Promise<{ irPath: string; markdownPath: string }>;
  copyText: (text: string) => Promise<boolean>;
  revealInFolder: (filePath: string) => Promise<void>;
  openPathExternal: (target: string) => Promise<void>;
  launchTerminalCommand: (command: string, cwd?: string) => Promise<boolean>;
  readLocalFile: (rawPathOrUri: string) => Promise<LocalFilePreview | null>;
  getMcpConfigSnippet: () => Promise<string>;
}
