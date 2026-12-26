import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  Code2,
  Copy,
  CopyPlus,
  ExternalLink,
  Eye,
  FileText,
  Folder,
  FolderOpen,
  Gauge,
  Plug,
  RefreshCw,
  Search,
  SlidersHorizontal,
  Sparkles,
  MessagesSquare,
  SquarePen,
  Terminal,
  X,
} from 'lucide-react';
import type { AgentId, CanonicalSession, TokenUsageBucket } from '../shared/ir';
import type { ChatUpdate, HandoffResult, HubOverview, LocalFilePreview, NativeLive, TransferMode } from '../shared/types';
import { buildHandoffPrompt, modeNames } from '../shared/handoff';
import {
  buildSidebarNodes,
  filterAndGroupSidebarNodes,
  nodeMatchesAgent,
  normalizeProjectGroup,
  type SidebarThreadNode,
} from '../shared/sidebar-tree';
import { MarkdownView } from './components/MarkdownView';
import { SharedComposer, chatNames } from './components/SharedComposer';
import { AppPairing, findPair, pairDetails, pairHealth, pairSummary } from './components/AppPairing';
import { ChatTurn, LiveProgress } from './components/MessageItem';
import { TurnMinimap, type MinimapTurn } from './components/TurnMinimap';
import { displayPage } from './chat-display';
import { NativeCopy } from './components/NativeCopy';
import { AgentBrandIcon, HubLogoIcon, UnifiedIcon } from './components/BrandIcons';

const PAGE_CHUNK = 36;
const SCROLL_BATCH = 48;
type TransferPreset = 'smart' | 'active-context' | 'full-history' | 'recent-8' | 'recent-20';

function resolveTransferPreset(preset: TransferPreset): { transferMode: TransferMode; recentTurns?: number } {
  if (preset === 'smart') return { transferMode: 'smart' };
  if (preset === 'active-context') return { transferMode: 'active-context' };
  if (preset === 'full-history') return { transferMode: 'full-history' };
  return { transferMode: 'recent-turns', recentTurns: preset === 'recent-20' ? 20 : 8 };
}

export function App() {
  const [pairOpen, setPairOpen] = useState(false);
  const [copyOpen, setCopyOpen] = useState(false);
  const [showLegacy, setShowLegacy] = useState(false);
  const [overview, setOverview] = useState<HubOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [selectedAgent, setSelectedAgent] = useState<AgentId | 'all' | 'unified'>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [searchOpen, setSearchOpen] = useState(false);
  const [filterOpen, setFilterOpen] = useState(false);
  const [tokenOpen, setTokenOpen] = useState(false);
  const [collapsedBundles, setCollapsedBundles] = useState<Record<string, boolean>>({});
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const tokenRef = useRef<HTMLDivElement | null>(null);

  const [selectedUid, setSelectedUid] = useState<string | null>(null);
  const [session, setSession] = useState<CanonicalSession | null>(null);
  const [creating, setCreating] = useState(false);
  const [chatError, setChatError] = useState('');
  const [live, setLive] = useState<ChatUpdate['live']>();
  const [nativeLive, setNativeLive] = useState<NativeLive | undefined>();
  const [delivery, setDelivery] = useState<ChatUpdate['direct']>();
  const [running, setRunning] = useState<ChatUpdate['running']>();
  const [loadingSession, setLoadingSession] = useState(false);
  const nativeStampRef = useRef<string | undefined>(undefined);
  const selectedUidRef = useRef<string | null>(null);
  selectedUidRef.current = selectedUid;

  const [viewMode, setViewMode] = useState<'chat' | 'ir'>('chat');
  const [visibleCount, setVisibleCount] = useState(PAGE_CHUNK);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [showJumpBottom, setShowJumpBottom] = useState(false);

  const [targetAgent, setTargetAgent] = useState<AgentId>('antigravity');
  const [transferPreset, setTransferPreset] = useState<TransferPreset>('smart');
  const [extraInstruction, setExtraInstruction] = useState('');
  const [handoffBusy, setHandoffBusy] = useState(false);
  const [handoffResult, setHandoffResult] = useState<HandoffResult | null>(null);
  const [handoffError, setHandoffError] = useState<string | null>(null);
  const [handoffPreviewOpen, setHandoffPreviewOpen] = useState(false);
  const [handoffPreviewRaw, setHandoffPreviewRaw] = useState(false);

  const [mcpModalOpen, setMcpModalOpen] = useState(false);
  const [mcpSnippet, setMcpSnippet] = useState('');
  const [filePreview, setFilePreview] = useState<LocalFilePreview | null>(null);
  const [filePreviewError, setFilePreviewError] = useState<string | null>(null);
  const [lightboxSrc, setLightboxSrc] = useState<string | null>(null);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const showJumpRef = useRef(false);
  const scrollAnchorRef = useRef<{ height: number; top: number } | null>(null);
  const pendingJumpRef = useRef<string | null>(null);
  const readyForAutoLoadRef = useRef(false);

  const loadOverview = useCallback(async (forceRefresh = false) => {
    setLoading(true);
    try {
      const data = await window.sessionHub.getOverview(forceRefresh);
      setOverview(data);
      if (data.sessions.length > 0) {
        const nodes = buildSidebarNodes(data.sessions, data.appLinks);
        const preferred = [...nodes].sort((a, b) => {
          const ua = a.session.shared ? 1 : 0;
          const ub = b.session.shared ? 1 : 0;
          if (ua !== ub) return ub - ua;
          return b.sortUpdatedAt.localeCompare(a.sortUpdatedAt);
        })[0]?.session.uid ?? data.sessions[0].uid;
        setSelectedUid((prev) => prev ?? preferred);
      }
      const cur = selectedUidRef.current;
      if (forceRefresh && cur && !cur.startsWith('shared:')) {
        nativeStampRef.current = undefined;
        const fresh = await window.sessionHub.syncNative(cur).catch(() => null);
        if (fresh?.session && selectedUidRef.current === cur) {
          nativeStampRef.current = fresh.stamp;
          setSession(fresh.session);
          setNativeLive(fresh.live);
        }
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadOverview(false);
  }, [loadOverview]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setSearchOpen(true);
        requestAnimationFrame(() => searchInputRef.current?.focus());
        return;
      }
      if (e.key === 'Escape') {
        setLightboxSrc(null);
        setFilePreview(null);
        setFilePreviewError(null);
        setMcpModalOpen(false);
        setHandoffPreviewOpen(false);
        setTokenOpen(false);
        if (searchOpen && !searchQuery) setSearchOpen(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [searchOpen, searchQuery]);

  useEffect(() => {
    if (!tokenOpen) return;
    const onDown = (e: MouseEvent) => {
      if (tokenRef.current && !tokenRef.current.contains(e.target as Node)) setTokenOpen(false);
    };
    window.addEventListener('mousedown', onDown);
    return () => window.removeEventListener('mousedown', onDown);
  }, [tokenOpen]);

  const handleLinkClick = useCallback(async (href?: string) => {
    if (!href) return;
    if (/^https?:\/\//i.test(href)) {
      await window.sessionHub.openPathExternal(href);
      return;
    }
    setFilePreviewError(null);
    const preview = await window.sessionHub.readLocalFile(href);
    if (preview) {
      setFilePreview(preview);
    } else {
      setFilePreviewError(`无法读取文件：${href}`);
    }
  }, []);

  useEffect(() => {
    if (!selectedUid) {
      setSession(null);
      return;
    }
    let cancelled = false;
    setLoadingSession(true);
    setShowLegacy(false);
    setPairOpen(false);
    setTokenOpen(false);
    setChatError('');
    setRunning(undefined);
    setDelivery(undefined);
    setLive(undefined);
    setNativeLive(undefined);
    nativeStampRef.current = undefined;
    setExtraInstruction('');
    setHandoffResult(null);
    setHandoffError(null);
    setHandoffPreviewOpen(false);
    setVisibleCount(PAGE_CHUNK);
    setViewMode('chat');
    readyForAutoLoadRef.current = false;
    scrollAnchorRef.current = null;
    pendingJumpRef.current = null;

    const loader = selectedUid.startsWith('shared:')
      ? window.sessionHub.getSession(selectedUid).then((res) => ({ session: res, stamp: undefined as string | undefined, live: undefined as NativeLive | undefined }))
      : window.sessionHub.syncNative(selectedUid).then((u) => ({ session: u?.session ?? null, stamp: u?.stamp, live: u?.live }));

    loader
      .then(({ session: res, stamp, live: nextLive }) => {
        if (cancelled) return;
        nativeStampRef.current = stamp;
        setSession(res);
        setNativeLive(nextLive);
        if (res) {
          setTargetAgent(res.agent === 'antigravity' ? 'codex' : 'antigravity');
        }
      })
      .catch(error => {
        if (!cancelled) {
          setSession(null);
          setNativeLive(undefined);
          setChatError(String(error));
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingSession(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedUid]);

  // Live auto-refresh for standalone/child native sessions (zero-parse when mtime/size unchanged)
  useEffect(() => {
    if (!selectedUid || selectedUid.startsWith('shared:')) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout>;
    async function pollNative() {
      if (document.hidden && !nativeLive) {
        if (alive) timer = setTimeout(pollNative, 3500);
        return;
      }
      let delay = 2200;
      try {
        const update = await window.sessionHub.syncNative(selectedUid!, nativeStampRef.current);
        if (!alive) return;
        if (update) {
          nativeStampRef.current = update.stamp;
          if (update.changed && update.session) {
            const fresh = update.session;
            setSession(fresh);
            setNativeLive(update.live);
            setOverview(prev => {
              if (!prev) return prev;
              const nextSessions = prev.sessions.map(s => s.uid === fresh.uid
                ? {
                    ...s,
                    title: fresh.title,
                    preview: fresh.preview,
                    updatedAt: fresh.updatedAt,
                    messageCount: fresh.messageCount,
                    userMessageCount: fresh.userMessageCount,
                    model: fresh.model,
                    thoughtLevel: fresh.thoughtLevel,
                  }
                : s);
              return { ...prev, sessions: nextSessions };
            });
            void window.sessionHub.listAppLinks().then(links => {
              if (alive) setOverview(prev => prev ? { ...prev, appLinks: links } : prev);
            }).catch(() => {});
          }
          if (update.live) delay = 1100;
        }
      } catch { /* retry next tick */ }
      if (alive) timer = setTimeout(pollNative, delay);
    }
    const onVis = () => {
      if (!document.hidden && alive) {
        clearTimeout(timer);
        void pollNative();
      }
    };
    document.addEventListener('visibilitychange', onVis);
    timer = setTimeout(pollNative, nativeLive ? 1100 : 2200);
    return () => {
      alive = false;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [selectedUid, Boolean(nativeLive)]);

  // Auto-scroll straight to latest turn at bottom on session open
  useEffect(() => {
    if (!session || loadingSession || viewMode !== 'chat') return;
    readyForAutoLoadRef.current = false;
    const raf = requestAnimationFrame(() => {
      const el = scrollRef.current;
      if (el) {
        el.scrollTop = el.scrollHeight;
      }
      showJumpRef.current = false;
      setShowJumpBottom(false);
      readyForAutoLoadRef.current = true;
    });
    return () => cancelAnimationFrame(raf);
  }, [session?.uid, loadingSession, viewMode]);

  const createChat = async (sourceUid?: string) => {
    if (creating) return;
    setCreating(true);
    setChatError('');
    try {
      const thread = await window.sessionHub.createChat(sourceUid);
      if (!thread) return;
      setOverview(prev => prev && ({ ...prev, sessions: [thread, ...prev.sessions.filter(s => s.uid !== thread.uid)] }));
      setSelectedAgent('all');
      setSearchQuery('');
      setSelectedUid(thread.uid);
    } catch (e) {
      setChatError(String(e));
    } finally {
      setCreating(false);
    }
  };

  const updateChat = useCallback((update: ChatUpdate) => {
    const { messages, shared, uid } = update;
    setLive(prev => {
      const a = prev ?? [], b = update.live ?? [];
      if (a.length === b.length && a.every((x, i) =>
        JSON.stringify(x.wait) === JSON.stringify(b[i].wait) &&
        x.agent === b[i].agent && x.started === b[i].started && x.updated === b[i].updated &&
        x.tools === b[i].tools && x.pending === b[i].pending && x.action === b[i].action)) return prev;
      return update.live;
    });
    setDelivery(prev => prev?.id === update.direct?.id && prev?.state === update.direct?.state &&
      prev?.observed === update.direct?.observed && prev?.issue === update.direct?.issue ? prev : update.direct);
    setRunning(prev => prev?.agent === update.running?.agent && prev?.preview === update.running?.preview && prev?.request === update.running?.request
      && prev?.tools === update.running?.tools && prev?.stopping === update.running?.stopping ? prev : update.running);
    setSession(prev => {
      if (!prev?.shared || prev.uid !== uid || prev.shared.count !== update.offset) return prev;
      const statsChanged = Boolean(update.tokenStats) && (
        prev.tokenStats?.totalTokens !== update.tokenStats?.totalTokens ||
        prev.tokenStats?.cachedInputTokens !== update.tokenStats?.cachedInputTokens ||
        prev.tokenStats?.outputTokens !== update.tokenStats?.outputTokens ||
        prev.tokenStats?.requests !== update.tokenStats?.requests
      );
      if (!messages.length && !update.toolUpdates?.length && !statsChanged && prev.shared.warning === shared.warning && prev.shared.selected === shared.selected && prev.shared.constraints === shared.constraints) return prev;
      const patches = new Map(update.toolUpdates?.map(m => [m.id, m.toolCalls]));
      const merge = (list: typeof prev.messages) => [
        ...(patches.size ? list.map(m => patches.has(m.id) ? { ...m, toolCalls: patches.get(m.id) } : m) : list),
        ...messages,
      ];
      const active = prev.activeContext;
      const first = !prev.messageCount && messages.find(m => m.role === 'user');
      const nextMessages = merge(prev.messages);
      return { ...prev, shared, tokenStats: update.tokenStats ?? prev.tokenStats, title: first ? first.text.slice(0, 90) : prev.title,
        messages: nextMessages, messageCount: prev.messageCount + messages.length,
        userMessageCount: prev.userMessageCount + messages.filter(m => m.role === 'user').length,
        activeContext: { ...active, messages: messages.length || patches.size ? merge(active.messages) : active.messages,
          charCount: active.charCount + messages.reduce((n, m) => n + m.text.length, 0) } };
    });
    if (messages.length) {
      setOverview(prev => {
        const thread = prev?.sessions.find(s => s.uid === uid);
        if (!prev || !thread) return prev;
        const first = !thread.messageCount && messages.find(m => m.role === 'user');
        const changed = { ...thread, shared, updatedAt: new Date().toISOString(), messageCount: shared.baseCount + shared.count,
          title: first ? first.text.slice(0, 90) : thread.title, preview: messages[messages.length - 1].text.slice(0, 90) };
        return { ...prev, sessions: [changed, ...prev.sessions.filter(s => s.uid !== uid)] };
      });
    }
  }, []);

  useEffect(() => {
    if (session && viewMode === 'chat' && !showJumpRef.current) {
      const el = scrollRef.current;
      if (el) el.scrollTop = el.scrollHeight;
    }
  }, [session?.messageCount, session?.updatedAt, session?.shared?.toolRevision, live, nativeLive, running, delivery, viewMode]);

  const sidebarNodes = useMemo(
    () => (overview ? buildSidebarNodes(overview.sessions, overview.appLinks) : []),
    [overview]
  );

  const filters = useMemo(
    () =>
      overview?.agents.map((agent) => ({
        ...agent,
        sessionCount: sidebarNodes.filter((node) => nodeMatchesAgent(node, agent.id)).length,
      })) ?? [],
    [overview, sidebarNodes]
  );

  const unifiedCount = useMemo(
    () => sidebarNodes.filter((n) => Boolean(n.session.shared)).length,
    [sidebarNodes]
  );

  const groupedThreads = useMemo(() => {
    const baseNodes = selectedAgent === 'unified'
      ? sidebarNodes.filter((n) => Boolean(n.session.shared))
      : sidebarNodes;
    const grouped = filterAndGroupSidebarNodes(
      baseNodes,
      selectedAgent === 'unified' ? 'all' : selectedAgent,
      searchQuery
    );
    const unifiedFirst = (list: SidebarThreadNode[]) =>
      [...list].sort((a, b) => {
        const ua = a.session.shared ? 1 : 0;
        const ub = b.session.shared ? 1 : 0;
        if (ua !== ub) return ub - ua;
        return b.sortUpdatedAt.localeCompare(a.sortUpdatedAt);
      });
    return {
      ...grouped,
      projects: grouped.projects.map(([name, list]): [string, SidebarThreadNode[]] => [name, unifiedFirst(list)]),
      ungrouped: unifiedFirst(grouped.ungrouped),
    };
  }, [sidebarNodes, selectedAgent, searchQuery]);

  const toggleBundle = useCallback((uid: string) => {
    setCollapsedBundles((prev) => ({ ...prev, [uid]: !prev[uid] }));
  }, []);

  const { turns, hiddenEarlierCount } = useMemo(
    () => displayPage(session?.messages ?? [], visibleCount, !!session?.shared),
    [session?.messages, session?.shared, visibleCount]
  );

  const hiddenEarlierRef = useRef(0);
  hiddenEarlierRef.current = hiddenEarlierCount;

  const loadEarlierHistory = useCallback(() => {
    const el = scrollRef.current;
    if (!el || hiddenEarlierRef.current <= 0 || scrollAnchorRef.current) return;
    scrollAnchorRef.current = { height: el.scrollHeight, top: el.scrollTop };
    setVisibleCount(c => c + SCROLL_BATCH);
  }, []);

  // Synchronously anchor scroll position when prepending older history (zero jump!)
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (scrollAnchorRef.current) {
      const { height, top } = scrollAnchorRef.current;
      const delta = el.scrollHeight - height;
      if (delta > 0) el.scrollTop = top + delta;
      scrollAnchorRef.current = null;
    }
    if (pendingJumpRef.current) {
      const targetId = pendingJumpRef.current;
      const node = el.querySelector<HTMLElement>(`[data-user-turn-id="${CSS.escape(targetId)}"]`);
      if (node) {
        pendingJumpRef.current = null;
        node.scrollIntoView({ behavior: 'smooth', block: 'center' });
        node.classList.remove('turn-jump-highlight');
        void node.offsetWidth;
        node.classList.add('turn-jump-highlight');
        setTimeout(() => node.classList.remove('turn-jump-highlight'), 1300);
      }
    }
  }, [visibleCount, turns.length, session?.uid]);

  const handleMinimapJump = useCallback((turn: MinimapTurn) => {
    const el = scrollRef.current;
    const total = session?.messages.length ?? 0;
    const needed = total - turn.rawMessageIndex + 12;
    if (needed > visibleCount) {
      pendingJumpRef.current = turn.userMsgId;
      setVisibleCount(needed);
      return;
    }
    const node = el?.querySelector<HTMLElement>(`[data-user-turn-id="${CSS.escape(turn.userMsgId)}"]`);
    if (node) {
      node.scrollIntoView({ behavior: 'smooth', block: 'center' });
      node.classList.remove('turn-jump-highlight');
      void node.offsetWidth;
      node.classList.add('turn-jump-highlight');
      setTimeout(() => node.classList.remove('turn-jump-highlight'), 1300);
    }
  }, [session?.messages.length, visibleCount]);

  // Zero-re-render scroll handler: auto-loads earlier history seamlessly on scroll-up & toggles jump button
  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const shouldShow = distFromBottom > 280;
    if (shouldShow !== showJumpRef.current) {
      showJumpRef.current = shouldShow;
      setShowJumpBottom(shouldShow);
    }
    if (
      readyForAutoLoadRef.current &&
      hiddenEarlierRef.current > 0 &&
      !scrollAnchorRef.current &&
      el.scrollTop < 260 &&
      el.scrollHeight > el.clientHeight + 80
    ) {
      loadEarlierHistory();
    }
  }, [loadEarlierHistory]);

  const scrollToBottom = useCallback(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, []);

  const handleCopy = useCallback(async (id: string, text: string) => {
    await window.sessionHub.copyText(text);
    setCopiedId(id);
    setTimeout(() => setCopiedId((prev) => (prev === id ? null : prev)), 1500);
  }, []);

  const sessionStats = useMemo(() => {
    if (!session) return { imageCount: 0, toolResultCount: 0 };
    let imageCount = 0;
    let toolResultCount = 0;
    for (const m of session.messages) {
      imageCount += m.images?.length ?? 0;
      for (const t of m.toolCalls ?? []) {
        if (t.resultPreview) toolResultCount += 1;
      }
    }
    return { imageCount, toolResultCount };
  }, [session]);

  const handoffPreview = useMemo(() => {
    if (!handoffPreviewOpen || !session) return null;
    const { transferMode, recentTurns } = resolveTransferPreset(transferPreset);
    return buildHandoffPrompt(session, '~/.agent-session-hub/handoffs/<发送时自动生成归档>.md', {
      transferMode,
      recentTurns,
      extraInstruction: extraInstruction.trim() || undefined,
    });
  }, [handoffPreviewOpen, session, transferPreset, extraInstruction]);

  const handleContinue = async () => {
    if (!session || handoffBusy) return;
    setHandoffBusy(true);
    setHandoffResult(null);
    setHandoffError(null);
    try {
      const { transferMode, recentTurns } = resolveTransferPreset(transferPreset);
      const res = await window.sessionHub.continueInAgent(session.uid, {
        targetAgent,
        transferMode,
        recentTurns,
        extraInstruction: extraInstruction.trim() || undefined,
        autoLaunch: true,
      });
      setHandoffResult(res);
      setHandoffPreviewOpen(false);
      if (res.mode === 'native-session') {
        void loadOverview(true);
      }
    } catch (err) {
      setHandoffError(err instanceof Error ? err.message : String(err));
    } finally {
      setHandoffBusy(false);
    }
  };

  const openMcpModal = async () => {
    const snippet = await window.sessionHub.getMcpConfigSnippet();
    setMcpSnippet(snippet);
    setMcpModalOpen(true);
  };

  const pair = session && findPair(overview?.appLinks ?? [], session);
  const keepLiveVisible = useCallback(() => {
    const el = scrollRef.current;
    if (el && !showJumpRef.current) el.scrollTop = el.scrollHeight;
  }, []);
  async function openLive(agent: NativeLive['agent']) {
    if (agent === 'codex' && pair) return window.sessionHub.openDirect(pair.thread, pair.id, agent);
    if (agent === 'codex' && session?.agent === 'codex' && !session.shared && /^[a-f0-9-]{36}$/.test(session.nativeId))
      return window.sessionHub.openNativeCopy('codex', session.nativeId);
    if (!await window.sessionHub.openDesktopApp(agent)) throw Error('未能打开原生 App');
  }
  const wbSessionSummary = useMemo(() => {
    if (!session?.shared || !overview) return undefined;
    const wbUid = pair?.workbuddy
      ? `workbuddy:${pair.workbuddy.id}`
      : session.shared.followed?.find(u => u.startsWith('workbuddy:'))
        ?? (session.shared.sourceUid?.startsWith('workbuddy:') ? session.shared.sourceUid : undefined);
    return wbUid ? overview.sessions.find(s => s.uid === wbUid) : undefined;
  }, [session, overview, pair?.workbuddy?.id]);
  const owningThread = useMemo(() => {
    if (!session || session.shared || !overview) return undefined;
    if (pair) return overview.sessions.find(s => s.uid === pair.thread);
    return overview.sessions.find(s =>
      s.shared && (
        s.shared.followed?.includes(session.uid) ||
        s.shared.sourceUid === session.uid ||
        Object.entries(s.shared.bindings).some(([ag, b]) => b && `${ag}:${b.nativeId}` === session.uid)
      )
    );
  }, [session, overview, pair]);
  useEffect(() => {
    if (!pair) return;
    let stopped = false;
    const timer = setInterval(async () => {
      try {
        const appLinks = await window.sessionHub.listAppLinks();
        if (!stopped) setOverview(old => old && JSON.stringify(old.appLinks) !== JSON.stringify(appLinks) ? { ...old, appLinks } : old);
      } catch { /* Keep the previous status until the next refresh. */ }
    }, 3000);
    return () => { stopped = true; clearInterval(timer); };
  }, [pair?.id]);

  const agentColor = (id: AgentId) => overview?.agents.find((a) => a.id === id)?.accentColor ?? '#6366f1';
  const agentShort = (id: AgentId) => {
    switch (id) {
      case 'codex':
        return 'Codex';
      case 'antigravity':
        return 'AG';
      case 'workbuddy':
        return 'WorkBuddy';
      case 'claude-code':
        return 'Claude';
      case 'gemini-cli':
        return 'Gemini';
      case 'cursor':
        return 'Cursor';
    }
  };
  const agentFullName = (id: AgentId) => overview?.agents.find((a) => a.id === id)?.name ?? id;

  const isSearching = searchQuery.trim().length > 0;
  const renderThreadNode = (node: SidebarThreadNode) => {
    const item = node.session;
    if (node.children.length === 0) {
      return (
        <button
          key={item.uid}
          className={`thread-item ${item.shared ? 'unified-solo' : ''} ${selectedUid === item.uid ? 'selected' : ''}`}
          onClick={() => setSelectedUid(item.uid)}
          title={`${item.title}\n来源: ${item.shared ? '统一会话（当前未挂原生子会话）' : agentFullName(item.agent)} · ${formatRelativeTime(item.updatedAt)}`}
        >
          {item.shared ? (
            <span className="thread-lead-icon" title="统一会话"><UnifiedIcon size={14} /></span>
          ) : (
            <span className="thread-lead-icon" title={agentFullName(item.agent)}><AgentBrandIcon agent={item.agent} size={14} /></span>
          )}
          <span className="thread-title">{item.title}</span>
          {item.shared && <span className="thread-meta-label">统一</span>}
        </button>
      );
    }

    const isCollapsed = !isSearching && Boolean(collapsedBundles[item.uid]);
    const isParentSelected = selectedUid === item.uid;
    const hasSelectedChild = node.children.some((c) => c.uid === selectedUid);

    return (
      <div
        key={item.uid}
        className={`thread-bundle ${isParentSelected || hasSelectedChild ? 'has-active' : ''} ${
          isCollapsed ? 'collapsed' : 'expanded'
        }`}
      >
        <div className={`bundle-parent-row ${isParentSelected ? 'selected' : ''}`}>
          <button
            type="button"
            className="bundle-toggle-btn"
            aria-label={isCollapsed ? '展开关联的 Agent 会话' : '收起关联的 Agent 会话'}
            aria-expanded={!isCollapsed}
            title={isCollapsed ? `展开 ${node.children.length} 个关联会话` : '收起关联会话'}
            onClick={() => toggleBundle(item.uid)}
          >
            {isCollapsed ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
          </button>
          <button
            type="button"
            className="bundle-select-btn"
            onClick={() => setSelectedUid(item.uid)}
            title={`${item.title}\n统一会话 · 包含 ${node.children.length} 个 Agent 会话 · ${formatRelativeTime(node.sortUpdatedAt)}`}
          >
            <span className="thread-lead-icon" title="统一会话"><UnifiedIcon size={14} /></span>
            <span className="thread-title">{item.title}</span>
            <span className="thread-meta-label">{node.children.length}</span>
          </button>
        </div>

        {!isCollapsed && (
          <div className="bundle-children">
            {node.children.map((child) => (
              <button
                key={child.uid}
                type="button"
                className={`thread-item bundle-child ${selectedUid === child.uid ? 'selected' : ''}`}
                onClick={() => setSelectedUid(child.uid)}
                title={`${child.title}\n来源: ${agentFullName(child.agent)} · ${formatRelativeTime(child.updatedAt)}`}
              >
                <span className="thread-lead-icon"><AgentBrandIcon agent={child.agent} size={13} /></span>
                <span className="thread-title">{child.title}</span>
                <span className="thread-meta-label">{agentShort(child.agent)}</span>
              </button>
            ))}
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="codex-shell">
      {/* Left Sidebar — Codex-minimal serene surface */}
      <aside className="sidebar sidebar-drag">
        <div className="sidebar-top sidebar-no-drag">
          <div className="brand-btn">
            <HubLogoIcon size={20} />
            <span>Session Hub</span>
          </div>
          <div className="sidebar-top-actions">
            <button
              className={`ghost-icon-btn ${filterOpen || selectedAgent !== 'all' ? 'active' : ''}`}
              title="按 Agent 筛选"
              aria-pressed={filterOpen}
              onClick={() => setFilterOpen((v) => !v)}
            >
              <SlidersHorizontal size={14} />
              {selectedAgent !== 'all' && <span className="icon-active-dot" />}
            </button>
            <button
              className={`ghost-icon-btn ${searchOpen || isSearching ? 'active' : ''}`}
              title="搜索会话或项目（⌘K）"
              aria-pressed={searchOpen}
              onClick={() => {
                setSearchOpen((v) => {
                  const next = !v;
                  if (next) requestAnimationFrame(() => searchInputRef.current?.focus());
                  else setSearchQuery('');
                  return next;
                });
              }}
            >
              <Search size={14} />
            </button>
            <button
              className="ghost-icon-btn"
              title="刷新本机全部 Agent 会话"
              onClick={() => void loadOverview(true)}
              disabled={loading}
            >
              <RefreshCw size={13} className={loading ? 'spin' : ''} />
            </button>
          </div>
        </div>

        <div className="sidebar-controls sidebar-no-drag">
          <button className="new-shared" disabled={creating} onClick={() => void createChat()}>
            <SquarePen size={15} strokeWidth={1.75} />
            <span>新建统一会话</span>
          </button>
          {chatError && <div className="chat-warning">{chatError}</div>}

          {(searchOpen || isSearching) && (
            <div className="search-wrap">
              <Search size={13} className="search-icon" />
              <input
                ref={searchInputRef}
                className="sidebar-search"
                placeholder="搜索会话或项目…"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
              />
              {searchQuery && (
                <button
                  type="button"
                  className="search-clear-btn"
                  aria-label="清空搜索"
                  onClick={() => setSearchQuery('')}
                >
                  <X size={12} />
                </button>
              )}
            </div>
          )}

          {(filterOpen || selectedAgent !== 'all') && (
            <div className="agent-filter-pills">
              <button
                className={`filter-pill ${selectedAgent === 'all' ? 'active' : ''}`}
                onClick={() => setSelectedAgent('all')}
              >
                全部 {sidebarNodes.length}
              </button>
              {unifiedCount > 0 && (
                <button
                  className={`filter-pill ${selectedAgent === 'unified' ? 'active' : ''}`}
                  onClick={() => setSelectedAgent('unified')}
                >
                  <UnifiedIcon size={12} />
                  统一 {unifiedCount}
                </button>
              )}
              {filters
                .filter((a) => a.sessionCount > 0 || a.installed)
                .map((ag) => (
                  <button
                    key={ag.id}
                    className={`filter-pill ${selectedAgent === ag.id ? 'active' : ''}`}
                    onClick={() => setSelectedAgent(ag.id)}
                  >
                    <AgentBrandIcon agent={ag.id} size={13} />
                    {agentShort(ag.id)} {ag.sessionCount}
                  </button>
                ))}
            </div>
          )}
        </div>

        <div className="sidebar-scroll sidebar-no-drag">
          {groupedThreads.projects.length > 0 && <div className="group-header muted-label">项目</div>}

          {groupedThreads.projects.map(([projectName, threads]) => (
            <div key={projectName} className="group-section">
              <div className="group-header">
                <Folder size={13} strokeWidth={1.7} />
                <span>{projectName}</span>
              </div>
              {threads.map(renderThreadNode)}
            </div>
          ))}

          {groupedThreads.ungrouped.length > 0 && (
            <div className="group-section">
              <div className="group-header muted-label">最近</div>
              {groupedThreads.ungrouped.map(renderThreadNode)}
            </div>
          )}
        </div>

        <div className="sidebar-footer sidebar-no-drag">
          <button className="footer-link-btn" onClick={() => void openMcpModal()}>
            <Plug size={14} strokeWidth={1.75} />
            <span>通用 MCP 接入</span>
          </button>
        </div>
      </aside>

      {/* Main White Canvas */}
      <main className="main-canvas">
        {!session && !loadingSession && (
          <div className="empty-state">
            <Sparkles size={26} color="#a1a1aa" strokeWidth={1.6} />
            <div className="empty-title">选择一个会话开始</div>
            <div className="empty-sub">
              左侧已按项目整理你本机的全部 Agent 会话，点开即可查看对话并跨端无缝接力。
            </div>
          </div>
        )}

        {loadingSession && (
          <div className="empty-state">
            <RefreshCw size={20} className="spin" />
            <div>正在加载会话…</div>
          </div>
        )}

        {session && !loadingSession && (
          <>
            <header className="canvas-topbar">
              <div className="topbar-left">
                <span className="topbar-title" title={session.title}>{session.title}</span>
                {session.shared ? (
                  <span className="workspace-hint" title={session.workspacePath}>
                    {normalizeProjectGroup(session.workspacePath) || session.workspacePath}
                  </span>
                ) : (
                  <>
                    <span className="topbar-agent-caption">
                      <span className="dot" style={{ background: agentColor(session.agent) }} />
                      {agentFullName(session.agent)}
                    </span>
                    {session.model && <span className="topbar-sub topbar-model">· {session.model}</span>}
                    {session.sourceUsage && (
                      <span
                        className="topbar-sub"
                        title="原 Agent 最近一次模型请求上报的上下文 token 用量"
                      >
                        · {session.sourceUsage.tokens.toLocaleString()}
                        {session.sourceUsage.window ? ` / ${Math.round(session.sourceUsage.window / 1000)}k` : ''}
                      </span>
                    )}
                  </>
                )}
              </div>

              <div className="topbar-right">
                {session.tokenStats && session.tokenStats.totalTokens > 0 && (() => {
                  const st = session.tokenStats!;
                  const rate = st.inputTokens > 0 ? Math.min(100, (st.cachedInputTokens / st.inputTokens) * 100) : null;
                  const uncached = Math.max(0, st.inputTokens - st.cachedInputTokens);
                  const byAgentEntries = Object.entries(st.byAgent ?? {}) as Array<[AgentId, TokenUsageBucket]>;
                  return (
                    <div className="token-pill-wrap" ref={tokenRef}>
                      <button
                        type="button"
                        className={`topbar-ghost-pill token-pill ${tokenOpen ? 'active' : ''}`}
                        aria-expanded={tokenOpen}
                        title="点击查看本会话 Token 消耗与缓存命中率详情"
                        onClick={() => setTokenOpen(v => !v)}
                      >
                        <Gauge size={13} />
                        <span className="token-pill-num">{formatTokens(st.totalTokens)}</span>
                        {rate !== null && (
                          <span className={`token-cache-badge ${rate >= 80 ? 'high' : rate >= 40 ? 'mid' : 'low'}`}>
                            缓存 {rate.toFixed(1)}%
                          </span>
                        )}
                      </button>

                      {tokenOpen && (
                        <div className="token-popover" role="dialog" aria-label="会话 Token 统计">
                          <div className="token-pop-head">
                            <strong>会话用量统计</strong>
                            {st.requests ? <span>{st.requests} 次模型调用</span> : null}
                          </div>

                          <div className="token-hero-grid">
                            <div className="token-hero-card">
                              <span className="token-label">总消耗</span>
                              <strong title={st.totalTokens.toLocaleString()}>{formatTokens(st.totalTokens)}</strong>
                            </div>
                            <div className="token-hero-card">
                              <span className="token-label">缓存命中率</span>
                              <strong className={rate !== null && rate >= 80 ? 'hit-high' : ''}>
                                {rate !== null ? rate.toFixed(1) + '%' : '—'}
                              </strong>
                            </div>
                          </div>

                          {rate !== null && (
                            <div className="token-bar-wrap">
                              <div className="token-bar-track">
                                <div className="token-bar-fill" style={{ width: `${rate.toFixed(1)}%` }} />
                              </div>
                              <div className="token-bar-legend">
                                <span>缓存命中 {formatTokens(st.cachedInputTokens)}</span>
                                <span>新输入 {formatTokens(uncached)}</span>
                              </div>
                            </div>
                          )}

                          <div className="token-detail-rows">
                            <div><span>总输入（含缓存）</span><b title={st.inputTokens.toLocaleString()}>{formatTokens(st.inputTokens)}</b></div>
                            <div><span>总输出{st.reasoningTokens ? `（含思考 ${formatTokens(st.reasoningTokens)}）` : ''}</span><b title={st.outputTokens.toLocaleString()}>{formatTokens(st.outputTokens)}</b></div>
                            {st.lastContextTokens && (
                              <div>
                                <span>最近单次上下文</span>
                                <b>{formatTokens(st.lastContextTokens)}{st.contextWindow ? ` / ${formatTokens(st.contextWindow)}` : ''}</b>
                              </div>
                            )}
                          </div>

                          {byAgentEntries.length > 1 && (
                            <div className="token-agents">
                              <div className="token-agents-title">按 Agent 分项</div>
                              {byAgentEntries.map(([ag, b]) => {
                                const r = b.inputTokens > 0 ? Math.min(100, (b.cachedInputTokens / b.inputTokens) * 100) : null;
                                return (
                                  <div key={ag} className="token-agent-row">
                                    <span className="token-agent-name">
                                      <AgentBrandIcon agent={ag} size={13} />
                                      {agentFullName(ag)}
                                    </span>
                                    <span className="token-agent-vals">
                                      <b>{formatTokens(b.totalTokens)}</b>
                                      {r !== null && <small>缓存 {r.toFixed(1)}%</small>}
                                    </span>
                                  </div>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })()}
                {(session.shared || session.agent === 'codex' || session.agent === 'antigravity' || session.agent === 'workbuddy' || !!pair) && (
                  <button
                    className={`topbar-ghost-pill pair-entry ${pair ? 'health-' + pairHealth(pair) : ''}`}
                    onClick={() => setPairOpen(true)}
                    title={pair ? pairDetails(pair) : '管理原生 App 互通及只读会话来源'}
                  >
                    {pair ? <span className={`health-dot ${pairHealth(pair)}`} /> : <Plug size={13} />}
                    <span>{pair ? pairSummary(pair) : session.shared ? '会话来源' : 'App 互通'}</span>
                  </button>
                )}
                {!session.shared && (
                  <button
                    className="topbar-ghost-pill shared-entry"
                    disabled={creating}
                    onClick={() => owningThread ? setSelectedUid(owningThread.uid) : void createChat(session.uid)}
                    title={owningThread ? `回到统一会话「${owningThread.title}」` : '保留当前对话，进入统一会话切换多个 Agent'}
                  >
                    <MessagesSquare size={13} />
                    <span>{creating ? '准备中…' : owningThread ? '进入统一会话' : '统一会话'}</span>
                  </button>
                )}
                {overview?.platform === 'darwin' && session.workspacePath && (
                  <button
                    className="ghost-icon-btn"
                    onClick={() => setCopyOpen(true)}
                    title="原生副本：将对话合并为原生 App 中的独立会话"
                    aria-label="原生副本"
                  >
                    <CopyPlus size={15} />
                  </button>
                )}
                <button
                  className={`ghost-icon-btn ${viewMode === 'ir' ? 'active' : ''}`}
                  onClick={() => setViewMode((m) => (m === 'ir' ? 'chat' : 'ir'))}
                  title={viewMode === 'ir' ? '返回对话视图' : '查看 Canonical IR 数据'}
                  aria-label="切换 IR 视图"
                  aria-pressed={viewMode === 'ir'}
                >
                  <Code2 size={15} />
                </button>
                <button
                  className="ghost-icon-btn"
                  onClick={() => void window.sessionHub.revealInFolder(session.sourceFilePath)}
                  title={session.shared ? '在访达中定位本地记录' : '在访达中定位原始会话文件'}
                  aria-label="定位源文件"
                >
                  <FolderOpen size={15} />
                </button>
              </div>
            </header>

            <div className="chat-viewport">
              {viewMode === 'chat' && (
                <TurnMinimap
                  messages={session.messages}
                  shared={!!session.shared}
                  fallbackAgent={session.agent}
                  scrollRef={scrollRef}
                  onJump={handleMinimapJump}
                />
              )}
              <div className="chat-scroll" ref={scrollRef} onScroll={handleScroll}>
                <div className="chat-column">
                  {viewMode === 'ir' ? (
                    <pre className="ir-pre">{JSON.stringify(session, (key, value) =>
                      key === 'images' && Array.isArray(value) ? value.map(() => '[本地图片]') : value, 2)}</pre>
                  ) : (
                    <>
                      {hiddenEarlierCount > 0 && (
                        <div className="history-top-cue">
                          <button
                            type="button"
                            className="history-top-btn"
                            onClick={loadEarlierHistory}
                          >
                            向上滚动自动加载更早记录 · 还有 {hiddenEarlierCount} 条
                          </button>
                        </div>
                      )}

                      {turns.map(turn => (
                        <ChatTurn key={session.uid + '/' + turn.first.id} turn={turn}
                          agent={turn.first.authorAgent ?? session.agent}
                          author={session.shared ? agentFullName(turn.first.authorAgent ?? session.agent) : undefined}
                          onLinkClick={handleLinkClick}
                          onImageClick={setLightboxSrc} />
                      ))}
                      {session.shared && !session.messages.length && !running && (
                        <div className="chat-welcome">
                          <MessagesSquare size={22} strokeWidth={1.6} />
                          <strong>在一个会话里切换 Agent</strong>
                          <span>配对已有会话后，即可直接向 Codex 或 Antigravity 原生会话发消息。</span>
                          <span className="welcome-path">{session.workspacePath}</span>
                        </div>
                      )}
                      {session.shared && delivery && !delivery.observed &&
                        <div className="turn-item user-turn"><div className="user-bubble">{delivery.request}</div></div>}
                      {session.shared && running && (
                        <div className="turn-item assistant-turn">
                          <div className="agent-author">{chatNames[running.agent]} · {running.stopping ? '正在停止' : '处理中'}
                            {!!running.tools && ' · ' + running.tools + ' 项工具记录'}</div>
                          <div className="chat-progress">{running.preview || '正在等待回复…'}</div>
                        </div>
                      )}
                      {session.shared && live?.map(item =>
                        <LiveProgress key={item.agent + item.started} item={item} name={chatNames[item.agent]}
                          onOpen={() => openLive(item.agent)} onResize={keepLiveVisible} />)}
                      {!session.shared && nativeLive && (
                        <LiveProgress key={nativeLive.agent + nativeLive.started} item={nativeLive} name={chatNames[nativeLive.agent]}
                          onOpen={() => openLive(nativeLive.agent)} onResize={keepLiveVisible} />
                      )}
                      {!session.shared && session.interruption && (
                        <div className="turn-item native-interruption" role="status">
                          <CircleAlert size={14} className="notice-icon warn" />
                          <span>{agentFullName(session.agent)} · {session.interruption.reason}</span>
                        </div>
                      )}
                      <div ref={bottomRef} />
                    </>
                  )}
                </div>
              </div>

              {showJumpBottom && viewMode === 'chat' && (
                <button className="jump-bottom-btn" onClick={scrollToBottom} title="跳到最新消息" aria-label="跳到最新消息">
                  <ArrowDown size={15} />
                </button>
              )}
            </div>

            {/* Clean Bottom Handoff Dock (solid backing, never bleeds cut text underneath) */}
            {session.shared && <SharedComposer key={session.uid} session={session} available={overview?.chatAgents ?? []}
              pair={pair?.thread === session.uid ? pair : undefined} workbuddySession={wbSessionSummary} atChatEnd={viewMode === 'chat' && !showJumpBottom}
              onPair={() => setPairOpen(true)} onUpdate={updateChat} />}
            {!session.shared && (pair || owningThread) && !showLegacy ? <div className="paired-dock">
              <div className="paired-dock-card">
                {pair ? (
                  <button className="topbar-ghost-pill pair-entry" onClick={() => setPairOpen(true)}>
                    <span className={`health-dot ${pairHealth(pair)}`} />
                    <span>查看互通状态</span>
                  </button>
                ) : (
                  <span className="topbar-ghost-pill pair-entry">
                    <span className="health-dot ready" />
                    <span>已接入统一会话</span>
                  </span>
                )}
                <span className="paired-dock-meta" aria-live="polite">
                  {pair ? pairDetails(pair) : `所属统一会话：${owningThread!.title}`}
                </span>
                <button className="meta-link-btn" onClick={() => setShowLegacy(true)}>单次接力</button>
                <button className="send-circle-btn compact" onClick={() => setSelectedUid((pair?.thread ?? owningThread!.uid))}>进入统一会话</button>
              </div>
            </div> : !session.shared && (
            <div className="composer-dock">
              <div className="composer-inner">
                {handoffResult && (
                  <div className="handoff-toast">
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                      <strong>{handoffResult.message}</strong>
                      <button className="ghost-icon-btn" onClick={() => setHandoffResult(null)}>
                        <X size={13} />
                      </button>
                    </div>
                    {handoffResult.launchCommand && <div className="toast-cmd">{handoffResult.launchCommand}</div>}
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                      {handoffResult.deepLinkUrl && (
                        <button
                          className="subtle-btn"
                          onClick={() => void window.sessionHub.openPathExternal(handoffResult.deepLinkUrl!)}
                          title="通过 antigravity:// 协议重新唤起并预填新对话"
                        >
                          <ExternalLink size={12} />
                          <span>重新唤起新对话</span>
                        </button>
                      )}
                      {handoffResult.shortPrompt && (
                        <button
                          className="subtle-btn"
                          onClick={() => void handleCopy('handoff-short', handoffResult.shortPrompt!)}
                          title="只复制 3 行路径指令，让目标 Agent 直接读完整接力包文件"
                        >
                          {copiedId === 'handoff-short' ? <Check size={12} /> : <Copy size={12} />}
                          <span>{copiedId === 'handoff-short' ? '已复制极简指令' : '复制极简指令'}</span>
                        </button>
                      )}
                      <button
                        className="subtle-btn"
                        onClick={() => void handleCopy('handoff-prompt', handoffResult.handoffPrompt)}
                      >
                        {copiedId === 'handoff-prompt' ? <Check size={12} /> : <Copy size={12} />}
                        <span>{copiedId === 'handoff-prompt' ? '已复制正文' : '复制完整正文'}</span>
                      </button>
                      {handoffResult.launchCommand && (
                        <button
                          className="subtle-btn"
                          onClick={() =>
                            void window.sessionHub.launchTerminalCommand(
                              handoffResult.launchCommand!,
                              handoffResult.launchCwd
                            )
                          }
                          title="通过原生终端脚本直接启动 CLI 会话（兼容 macOS 与 Windows）"
                        >
                          <Terminal size={12} />
                          <span>
                            {handoffResult.targetAgent === 'antigravity' ? '改用 agy 终端打开' : '在终端打开'}
                          </span>
                        </button>
                      )}
                      <button
                        className="subtle-btn"
                        onClick={() =>
                          void window.sessionHub.revealInFolder(
                            handoffResult.createdSessionPath || handoffResult.irArchivePath
                          )
                        }
                      >
                        <FolderOpen size={12} />
                        <span>查看生成文件</span>
                      </button>
                    </div>
                  </div>
                )}

                {handoffError && (
                  <div className="handoff-error" style={{ padding: '4px 6px' }}>
                    转换失败：{handoffError}
                  </div>
                )}

                <div className="composer-box">
                  <input
                    className="composer-input"
                    placeholder={`继续这段对话…（可选：输入补充要求，点右侧按钮直接转入 ${agentFullName(targetAgent)} 续聊）`}
                    value={extraInstruction}
                    onChange={(e) => setExtraInstruction(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                        e.preventDefault();
                        void handleContinue();
                      }
                    }}
                  />
                  <div className="composer-toolbar handoff-toolbar">
                    <div className="composer-left">
                      {overview?.agents.map((ag) => (
                        <button
                          key={ag.id}
                          className={`target-chip ${targetAgent === ag.id ? 'selected' : ''}`}
                          onClick={() => setTargetAgent(ag.id)}
                          title={ag.continueDescription}
                        >
                          <AgentBrandIcon agent={ag.id} size={13} />
                          <span>{agentShort(ag.id)}</span>
                        </button>
                      ))}
                    </div>

                    <div className="composer-right">
                      <select
                        className="mode-select"
                        value={transferPreset}
                        onChange={(e) => setTransferPreset(e.target.value as TransferPreset)}
                      >
                        <option value="smart">智能接力（默认）</option>
                        <option value="active-context">
                          轻量接力（{session.activeContext.messages.length} 条）
                        </option>
                        <option value="full-history">
                          高保真（全量 {session.messageCount} 条）
                        </option>
                        <option value="recent-8">最近 8 轮</option>
                        <option value="recent-20">最近 20 轮</option>
                      </select>

                      <button
                        className="ghost-icon-btn"
                        type="button"
                        onClick={() => setHandoffPreviewOpen(true)}
                        title="发送前查看实际传给目标 Agent 的接力包内容"
                        aria-label="预览接力包"
                      >
                        <Eye size={15} />
                      </button>

                      <button className="send-circle-btn" disabled={handoffBusy} onClick={() => void handleContinue()}>
                        <ArrowUp size={14} />
                        <span>{handoffBusy ? '转换中…' : `用 ${agentShort(targetAgent)} 继续`}</span>
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            </div>
            )}
          </>
        )}
      </main>

      {copyOpen && session && overview && <NativeCopy key={session.uid} session={session} overview={overview}
        close={() => setCopyOpen(false)} />}
      {pairOpen && session && overview && <AppPairing key={session.uid} session={session} overview={overview}
        refresh={() => loadOverview(true)} close={() => setPairOpen(false)}
        openThread={uid => { setPairOpen(false); setSelectedAgent('all'); setSearchQuery(''); setShowLegacy(false); setSelectedUid(uid); }} />}

      {/* Image Lightbox Modal */}
      {lightboxSrc && (
        <div className="modal-backdrop lightbox-backdrop" onClick={() => setLightboxSrc(null)}>
          <button
            type="button"
            className="lightbox-close-btn"
            aria-label="关闭大图预览"
            onClick={() => setLightboxSrc(null)}
          >
            <X size={18} />
          </button>
          <img
            src={lightboxSrc}
            alt="图片大图预览"
            className="lightbox-img"
            onClick={(e) => e.stopPropagation()}
          />
        </div>
      )}

      {/* Handoff Packet Preview Modal */}
      {handoffPreviewOpen && handoffPreview && session && (
        <div className="modal-backdrop" onClick={() => setHandoffPreviewOpen(false)}>
          <div className="doc-modal-card" onClick={(e) => e.stopPropagation()}>
            <div className="doc-modal-header">
              <div style={{ minWidth: 0 }}>
                <div className="doc-modal-title">
                  <Eye size={15} />
                  <span>接力包预览 · {modeNames[handoffPreview.mode]}</span>
                </div>
                <div className="doc-modal-path">
                  目标：{agentFullName(targetAgent)} · 约 {formatChars(handoffPreview.prompt.length)}
                  {sessionStats.toolResultCount > 0 ? ` · 含 ${sessionStats.toolResultCount} 条工具结果` : ''}
                  {sessionStats.imageCount > 0 ? ` · ${sessionStats.imageCount} 张截图可归档` : ''}
                  {session.sourceUsage ? ` · 原始用量 ${session.sourceUsage.tokens.toLocaleString()} tokens` : ''}
                </div>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                <div className="seg-group">
                  <button
                    className={`seg-btn ${!handoffPreviewRaw ? 'active' : ''}`}
                    onClick={() => setHandoffPreviewRaw(false)}
                  >
                    排版
                  </button>
                  <button
                    className={`seg-btn ${handoffPreviewRaw ? 'active' : ''}`}
                    onClick={() => setHandoffPreviewRaw(true)}
                  >
                    原文
                  </button>
                </div>
                <button
                  className="subtle-btn"
                  onClick={() => void handleCopy('preview-handoff', handoffPreview.prompt)}
                >
                  {copiedId === 'preview-handoff' ? <Check size={13} /> : <Copy size={13} />}
                  <span>{copiedId === 'preview-handoff' ? '已复制' : '复制'}</span>
                </button>
                <button
                  className="send-circle-btn"
                  disabled={handoffBusy}
                  onClick={() => void handleContinue()}
                >
                  <ArrowUp size={13} />
                  <span>{handoffBusy ? '转换中…' : `确认用 ${agentShort(targetAgent)} 继续`}</span>
                </button>
                <button className="subtle-btn" onClick={() => setHandoffPreviewOpen(false)}>
                  <X size={14} />
                  <span>关闭</span>
                </button>
              </div>
            </div>

            <div className="doc-modal-body">
              {handoffPreviewRaw ? (
                <pre className="ir-pre" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
                  {handoffPreview.prompt}
                </pre>
              ) : (
                <MarkdownView content={handoffPreview.prompt} onLinkClick={handleLinkClick} />
              )}
            </div>
          </div>
        </div>
      )}

      {/* In-App Document / Markdown Preview Drawer */}
      {(filePreview || filePreviewError) && (
        <div
          className="modal-backdrop"
          onClick={() => {
            setFilePreview(null);
            setFilePreviewError(null);
          }}
        >
          <div className="doc-modal-card" onClick={(e) => e.stopPropagation()}>
            <div className="doc-modal-header">
              <div style={{ minWidth: 0 }}>
                <div className="doc-modal-title">
                  <FileText size={15} />
                  <span>{filePreview ? filePreview.fileName : '文件打开失败'}</span>
                </div>
                {filePreview && <div className="doc-modal-path">{filePreview.path}</div>}
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                {filePreview && (
                  <>
                    <button
                      className="subtle-btn"
                      onClick={() => void window.sessionHub.revealInFolder(filePreview.path)}
                    >
                      <FolderOpen size={13} />
                      <span>定位</span>
                    </button>
                    <button
                      className="subtle-btn"
                      onClick={() => void window.sessionHub.openPathExternal(filePreview.path)}
                    >
                      <ExternalLink size={13} />
                      <span>外部打开</span>
                    </button>
                  </>
                )}
                <button
                  className="subtle-btn"
                  onClick={() => {
                    setFilePreview(null);
                    setFilePreviewError(null);
                  }}
                >
                  <X size={14} />
                  <span>关闭</span>
                </button>
              </div>
            </div>

            <div className="doc-modal-body">
              {filePreviewError && <div style={{ color: '#dc2626' }}>{filePreviewError}</div>}
              {filePreview && filePreview.isMarkdown && (
                <MarkdownView content={filePreview.content} onLinkClick={handleLinkClick} />
              )}
              {filePreview && !filePreview.isMarkdown && <pre className="ir-pre">{filePreview.content}</pre>}
              {filePreview?.truncated && (
                <div style={{ marginTop: 12, fontSize: 12, color: '#8e8e93' }}>
                  （文件超过 512 KB，预览已截断；可点击右上角「外部打开」查看完整文件）
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Universal MCP Modal */}
      {mcpModalOpen && (
        <div className="modal-backdrop" onClick={() => setMcpModalOpen(false)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <h3>通用 MCP Server（任意支持 MCP 的 Agent 零适配接力）</h3>
              <button className="ghost-icon-btn" onClick={() => setMcpModalOpen(false)}>
                <X size={15} />
              </button>
            </div>
            <p>
              将下方配置粘贴到 Antigravity、Codex、WorkBuddy、Claude Code、Cursor、Windsurf、Cline 等工具的 MCP 配置中，即可在对话框内直接检索并接管其他 Agent 的全部会话：
            </p>
            <pre className="ir-pre" style={{ maxHeight: 220 }}>
              {mcpSnippet}
            </pre>
            <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
              <button className="send-circle-btn" onClick={() => void handleCopy('mcp-snippet', mcpSnippet)}>
                {copiedId === 'mcp-snippet' ? <Check size={13} /> : <Copy size={13} />}
                <span>{copiedId === 'mcp-snippet' ? '已复制' : '一键复制配置'}</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function formatTokens(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(1)}k`;
  if (n < 100_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

function formatChars(chars: number): string {
  if (chars < 1000) return `${chars} 字`;
  return `${(chars / 1000).toFixed(1)}k 字`;
}

function formatRelativeTime(iso: string): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return '';
  const diff = Date.now() - t;
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return '刚刚';
  if (mins < 60) return `${mins} 分钟前`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs} 小时前`;
  const days = Math.floor(hrs / 24);
  if (days < 30) return `${days} 天前`;
  return iso.slice(0, 10);
}
