import fs from 'node:fs';
import path from 'node:path';
import type { AgentId, CanonicalSession, CanonicalSessionSummary } from '../shared/ir';
import type { AgentInfo, HandoffOptions, HandoffResult, HubOverview, NativeSessionUpdate } from '../shared/types';
import { AntigravityAdapter } from './adapters/antigravity';
import type { AgentAdapter } from './adapters/base';
import { ClaudeCodeAdapter } from './adapters/claude';
import { CodexAdapter } from './adapters/codex';
import { CursorAdapter } from './adapters/cursor';
import { GeminiCliAdapter } from './adapters/gemini-cli';
import { WorkBuddyAdapter } from './adapters/workbuddy';
import { resolvePlatformPaths, walkFiles, type PlatformPaths } from './paths';
import { AppBridge } from './app-bridge';
import { liveActivity } from './native-live';
import { SharedChats } from './shared-chats';
import { chatExecutable, type ChatRunner } from './chat-runner';
import { HubStore } from './store';

/**
 * Central Hub Engine (Hub-and-Spoke Architecture):
 * - Coordinates all registered AgentAdapters
 * - Maintains a fast in-memory index of CanonicalSessionSummary across all agents
 * - Routes ANY source session -> Canonical IR -> ANY target agent continuation
 */
export class SessionHubRegistry {
  readonly paths: PlatformPaths;
  readonly store: HubStore;
  private readonly adapters = new Map<AgentId, AgentAdapter>();
  private cachedSessions: CanonicalSessionSummary[] = [];
  private lastIndexedAt = '';
  private readonly rolloutCache = new Map<string, { files: string[]; dirs: [string, number][] }>();

  readonly bridge: AppBridge;
  readonly chats: SharedChats;

  constructor(customHome?: string, runner?: ChatRunner) {
    this.paths = resolvePlatformPaths(customHome);
    this.store = new HubStore(this.paths);
    this.register(new CodexAdapter());
    this.register(new AntigravityAdapter());
    this.register(new WorkBuddyAdapter());
    this.register(new ClaudeCodeAdapter());
    this.register(new GeminiCliAdapter());
    this.register(new CursorAdapter());
    this.chats = new SharedChats(this.paths, (uid, file) => this.readNative(uid, file), runner);
    this.bridge = new AppBridge(this.paths, this.chats);
  }

  linkApps(codex: string, antigravity: string, thread?: string) {
    const resolve = (uid: string, agent: AgentId) => {
      const item = this.cachedSessions.find(s => s.uid === uid && !s.shared && s.agent === agent);
      const session = item && this.getSession(uid);
      if (!session || session.workspacePath !== item?.workspacePath) throw Error('会话已变动，请刷新列表后重试。');
      return session;
    };
    return this.bridge.connect(resolve(codex, 'codex'), resolve(antigravity, 'antigravity'), thread);
  }

  linkWorkBuddy(linkId: string, workbuddyUid: string) {
    const link = this.bridge.linkForPanel(linkId);
    if (!link) throw Error('配对不存在，请刷新后重试。');
    const item = this.cachedSessions.find(s => s.uid === workbuddyUid && !s.shared && s.agent === 'workbuddy');
    const wb = item && this.getSession(workbuddyUid);
    if (!wb || wb.workspacePath !== item?.workspacePath) throw Error('WorkBuddy 会话已变动，请刷新列表后重试。');
    const cx = this.readNative('codex:' + link.codex.id, link.codex.file);
    const ag = this.readNative('antigravity:' + link.antigravity.id, link.antigravity.file);
    if (!cx || !ag) throw Error('现有 Codex 或 Antigravity 原会话不可读，请刷新后重试。');
    return this.bridge.attachWorkBuddy(linkId, wb, cx, ag);
  }

  unlinkWorkBuddy(linkId: string) {
    return this.bridge.detachWorkBuddy(linkId);
  }

  followSource(thread: string, uid: string, enabled: boolean) {
    if (typeof enabled !== 'boolean' || typeof uid !== 'string' || !/^(claude-code|gemini-cli|workbuddy):/.test(uid))
      throw Error('请选择 WorkBuddy、Claude Code 或 Gemini CLI 的原始会话。');
    if (!enabled) return this.chats.unfollow(thread, uid);
    const cached = this.cachedSessions.find(s => s.uid === uid && !s.shared);
    const session = cached && this.getSession(uid);
    if (!session || session.uid !== uid || session.sourceFilePath !== cached?.sourceFilePath ||
        cached.workspacePath !== session.workspacePath) throw Error('会话已变动，请刷新列表。');
    this.chats.follow(thread, session);
  }

  register(adapter: AgentAdapter): void {
    this.adapters.set(adapter.descriptor.id, adapter);
  }

  getAdapter(id: AgentId): AgentAdapter | undefined {
    return this.adapters.get(id);
  }

  refreshIndex(): CanonicalSessionSummary[] {
    const dedup = new Map<string, CanonicalSessionSummary>();
    for (const adapter of this.adapters.values()) {
      try {
        const list = adapter.listSessions(this.paths);
        for (const item of list) {
          const existing = dedup.get(item.uid);
          if (!existing || item.updatedAt > existing.updatedAt) {
            dedup.set(item.uid, item);
          }
        }
      } catch {
        // Never let one broken agent adapter crash the hub
      }
    }
    for (const thread of this.chats.list()) {
      dedup.set(thread.uid, thread);
      for (const [agent, binding] of Object.entries(thread.shared!.bindings)) {
        if (binding) dedup.delete(agent + ':' + binding.nativeId);
      }
    }
    const all = [...dedup.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    this.cachedSessions = all;
    this.lastIndexedAt = new Date().toISOString();
    return all;
  }

  getOverview(mcpServerEntryPath: string, forceRefresh = false): HubOverview {
    if (forceRefresh || this.cachedSessions.length === 0) {
      this.refreshIndex();
    }

    const counts = new Map<AgentId, number>();
    const workspaceSet = new Set<string>();
    for (const s of this.cachedSessions) {
      const participants = new Set([s.agent, ...Object.keys(s.shared?.bindings ?? {}) as AgentId[],
        ...(s.shared?.followed ?? []).map(uid => uid.split(':')[0] as AgentId)]);
      for (const agent of participants) counts.set(agent, (counts.get(agent) || 0) + 1);
      if (s.workspacePath) workspaceSet.add(s.workspacePath);
    }

    const agents: AgentInfo[] = [];
    for (const adapter of this.adapters.values()) {
      const d = adapter.descriptor;
      agents.push({
        ...d,
        installed: adapter.isInstalled(this.paths),
        sessionCount: counts.get(d.id) || 0,
        storagePath: adapter.getStoragePath(this.paths),
      });
    }

    return {
      appLinks: this.bridge.list(),
      platform: process.platform,
      chatAgents: (['codex', 'antigravity'] as const).filter(agent => chatExecutable(agent)),
      hubDataDir: this.paths.hubDataDir,
      mcpServerEntryPath,
      agents,
      sessions: this.cachedSessions,
      workspaces: [...workspaceSet].sort(),
      indexedAt: this.lastIndexedAt || new Date().toISOString(),
    };
  }

  searchSessions(query: string, agent?: AgentId | 'all', workspace?: string): CanonicalSessionSummary[] {
    if (this.cachedSessions.length === 0) {
      this.refreshIndex();
    }
    const q = query.trim().toLowerCase();
    return this.cachedSessions.filter((s) => {
      if (agent && agent !== 'all' && s.agent !== agent && !(s.shared && (agent in s.shared.bindings || s.shared.followed?.some(uid => uid.startsWith(agent + ':'))))) return false;
      if (workspace && workspace !== 'all' && s.workspacePath !== workspace) return false;
      if (!q) return true;
      return (
        s.title.toLowerCase().includes(q) ||
        s.preview.toLowerCase().includes(q) ||
        s.nativeId.toLowerCase().includes(q) ||
        (s.workspacePath?.toLowerCase().includes(q) ?? false) ||
        (s.model?.toLowerCase().includes(q) ?? false)
      );
    });
  }

  getSession(uid: string): CanonicalSession | null {
    if (uid.startsWith('shared:')) return this.chats.session(uid);
    return this.readNative(uid);
  }

  private nativeStamp(uid: string, file?: string): string | null {
    const colon = uid.indexOf(':');
    if (colon <= 0) return null;
    const agent = uid.slice(0, colon);
    const nativeId = uid.slice(colon + 1);
    let files: string[] = [];
    if (agent === 'codex') {
      const cached = this.rolloutCache.get(nativeId);
      const valid = cached && cached.files.length > 0 && cached.dirs.every(([dir, mtime]) => {
        try { return fs.statSync(dir).mtimeMs === mtime; } catch { return false; }
      });
      if (valid) {
        files = cached.files;
      } else {
        files = walkFiles(this.paths.codexSessionsDir, f => f.includes(nativeId) && /\.jsonl(\.zst)?$/.test(f), 5).sort();
        if (files.length) {
          const dirSet = new Set<string>([this.paths.codexSessionsDir, ...files.map(f => path.dirname(f))]);
          const dirs: [string, number][] = [];
          for (const d of dirSet) {
            try { dirs.push([d, fs.statSync(d).mtimeMs]); } catch { /* ignore */ }
          }
          this.rolloutCache.set(nativeId, { files, dirs });
        }
      }
    } else if (agent === 'antigravity') {
      const target = file || path.join(this.paths.antigravityBrainDir, nativeId, '.system_generated', 'logs', 'transcript.jsonl');
      files = [target];
    } else if (agent === 'workbuddy') {
      if (file) {
        files = [file];
      } else {
        files = walkFiles(this.paths.workbuddyProjectsDir, f => path.basename(f, '.jsonl') === nativeId, 3);
      }
    } else if (file) {
      files = [file];
    }
    if (!files.length && file) files = [file];
    if (!files.length) return null;
    return files.sort().map(f => {
      try {
        const stat = fs.statSync(f);
        return `${f}:${stat.size}:${stat.mtimeMs}`;
      } catch {
        return `${f}:missing`;
      }
    }).join('|');
  }

  syncNative(uid: string, prevStamp?: string): NativeSessionUpdate | null {
    if (uid.startsWith('shared:')) return null;
    const cached = this.cachedSessions.find(s => s.uid === uid);
    const stamp = this.nativeStamp(uid, cached?.sourceFilePath);
    if (stamp && prevStamp && stamp === prevStamp) {
      return { changed: false, stamp };
    }
    const session = this.readNative(uid, cached?.sourceFilePath);
    if (!session) return null;
    const finalStamp = this.nativeStamp(uid, session.sourceFilePath) ?? stamp ?? `${session.updatedAt}:${session.messageCount}`;
    if (prevStamp && finalStamp === prevStamp) {
      return { changed: false, stamp: finalStamp };
    }
    const live = liveActivity(session);
    return { changed: true, stamp: finalStamp, session, live };
  }

  private readNative(uid: string, file?: string): CanonicalSession | null {
    const colon = uid.indexOf(':');
    if (colon <= 0) return null;
    const agentId = uid.slice(0, colon) as AgentId;
    const nativeId = uid.slice(colon + 1);
    const adapter = this.adapters.get(agentId);
    if (!adapter) return null;

    const cached = this.cachedSessions.find((s) => s.uid === uid);
    return adapter.readSession(this.paths, nativeId, file ?? cached?.sourceFilePath);
  }

  exportSession(uid: string): { irPath: string; markdownPath: string; handoffPrompt: string } {
    const session = this.getSession(uid);
    if (!session) {
      throw new Error(`Session not found: ${uid}`);
    }
    const saved = this.store.saveHandoffArtifacts(session);
    return {
      irPath: saved.irPath,
      markdownPath: saved.markdownPath,
      handoffPrompt: saved.handoffPrompt,
    };
  }

  continueInAgent(uid: string, options: HandoffOptions): HandoffResult {
    const session = this.getSession(uid);
    if (!session) {
      throw new Error(`Session not found: ${uid}`);
    }
    const target = this.adapters.get(options.targetAgent);
    if (!target) {
      throw new Error(`Target agent adapter not registered: ${options.targetAgent}`);
    }
    const artifacts = this.store.saveHandoffArtifacts(session, {
      transferMode: options.transferMode,
      recentTurns: options.recentTurns,
      extraInstruction: options.extraInstruction,
    });
    return target.continueSession(this.paths, session, artifacts, options);
  }
}
