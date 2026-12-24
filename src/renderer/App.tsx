import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  Code2,
  Copy,
  CopyPlus,
  ExternalLink,
  Eye,
  FileText,
  Folder,
  FolderOpen,
  Plug,
  RefreshCw,
  Search,
  Sparkles,
  MessagesSquare,
  SquarePen,
  Terminal,
  X,
} from 'lucide-react';
import type { AgentId, CanonicalSession } from '../shared/ir';
import type { ChatUpdate, HandoffResult, HubOverview, LocalFilePreview, TransferMode } from '../shared/types';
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
import { displayPage } from './chat-display';
import { NativeCopy } from './components/NativeCopy';

const PAGE_CHUNK = 30;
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
  const [selectedAgent, setSelectedAgent] = useState<AgentId | 'all'>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [collapsedBundles, setCollapsedBundles] = useState<Record<string, boolean>>({});

  const [selectedUid, setSelectedUid] = useState<string | null>(null);
  const [session, setSession] = useState<CanonicalSession | null>(null);
  const [creating, setCreating] = useState(false);
  const [chatError, setChatError] = useState('');
  const [live, setLive] = useState<ChatUpdate['live']>();
  const [delivery, setDelivery] = useState<ChatUpdate['direct']>();
  const [running, setRunning] = useState<ChatUpdate['running']>();
  const [loadingSession, setLoadingSession] = useState(false);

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

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const showJumpRef = useRef(false);

  const loadOverview = useCallback(async (forceRefresh = false) => {
    setLoading(true);
    try {
      const data = await window.sessionHub.getOverview(forceRefresh);
      setOverview(data);
      if (data.sessions.length > 0) {
        setSelectedUid((prev) => prev ?? data.sessions[0].uid);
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
      if (e.key === 'Escape') {
        setFilePreview(null);
        setFilePreviewError(null);
        setMcpModalOpen(false);
        setHandoffPreviewOpen(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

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
    setChatError('');
    setRunning(undefined);
    setDelivery(undefined);
    setLive(undefined);
    setExtraInstruction('');
    setHandoffResult(null);
    setHandoffError(null);
    setHandoffPreviewOpen(false);
    setVisibleCount(PAGE_CHUNK);
    setViewMode('chat');

    window.sessionHub
      .getSession(selectedUid)
      .then((res) => {
        if (cancelled) return;
        setSession(res);
        if (res) {
          setTargetAgent(res.agent === 'antigravity' ? 'codex' : 'antigravity');
        }
      })
      .catch(error => {
        if (!cancelled) {
          setSession(null);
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

  // Auto-scroll straight to latest turn at bottom on session open
  useEffect(() => {
    if (!session || loadingSession || viewMode !== 'chat') return;
    requestAnimationFrame(() => {
      const el = scrollRef.current;
      if (el) {
        el.scrollTop = el.scrollHeight;
      }
      showJumpRef.current = false;
      setShowJumpBottom(false);
    });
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
    setLive(prev => JSON.stringify(prev) === JSON.stringify(update.live) ? prev : update.live);
    setDelivery(prev => prev?.id === update.direct?.id && prev?.state === update.direct?.state &&
      prev?.observed === update.direct?.observed && prev?.issue === update.direct?.issue ? prev : update.direct);
    setRunning(prev => prev?.agent === update.running?.agent && prev?.preview === update.running?.preview && prev?.request === update.running?.request
      && prev?.tools === update.running?.tools && prev?.stopping === update.running?.stopping ? prev : update.running);
    setSession(prev => {
      if (!prev?.shared || prev.uid !== uid || prev.shared.count !== update.offset) return prev;
      if (!messages.length && !update.toolUpdates?.length && prev.shared.warning === shared.warning && prev.shared.selected === shared.selected && prev.shared.constraints === shared.constraints) return prev;
      const patches = new Map(update.toolUpdates?.map(m => [m.id, m.toolCalls]));
      const merge = (list: typeof prev.messages) => [
        ...(patches.size ? list.map(m => patches.has(m.id) ? { ...m, toolCalls: patches.get(m.id) } : m) : list),
        ...messages,
      ];
      const active = prev.activeContext;
      const first = !prev.messageCount && messages.find(m => m.role === 'user');
      return { ...prev, shared, title: first ? first.text.slice(0, 90) : prev.title,
        messages: merge(prev.messages), messageCount: prev.messageCount + messages.length,
        userMessageCount: prev.userMessageCount + messages.filter(m => m.role === 'user').length,
        activeContext: { ...active, messages: merge(active.messages),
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
    if (session?.shared && viewMode === 'chat' && !showJumpRef.current) {
      const el = scrollRef.current;
      if (el) el.scrollTop = el.scrollHeight;
    }
  }, [session?.messageCount, session?.shared?.toolRevision, live, running, delivery, viewMode]);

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

  const groupedThreads = useMemo(
    () => filterAndGroupSidebarNodes(sidebarNodes, selectedAgent, searchQuery),
    [sidebarNodes, selectedAgent, searchQuery]
  );

  const toggleBundle = useCallback((uid: string) => {
    setCollapsedBundles((prev) => ({ ...prev, [uid]: !prev[uid] }));
  }, []);

  const { turns, hiddenEarlierCount } = useMemo(
    () => displayPage(session?.messages ?? [], visibleCount, !!session?.shared),
    [session?.messages, session?.shared, visibleCount]
  );

  // Zero-re-render scroll handler: only triggers React state when crossing threshold!
  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const shouldShow = distFromBottom > 280;
    if (shouldShow !== showJumpRef.current) {
      showJumpRef.current = shouldShow;
      setShowJumpBottom(shouldShow);
    }
  }, []);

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
          className={`thread-item ${selectedUid === item.uid ? 'selected' : ''}`}
          onClick={() => setSelectedUid(item.uid)}
          title={`${item.title}\n来源: ${item.shared ? '统一会话' : agentFullName(item.agent)} · ${formatRelativeTime(item.updatedAt)}`}
        >
          <span className="thread-title">{item.title}</span>
          <span
            className="agent-tag-mini"
            style={{
              background: item.shared ? '#e0eaff' : `${agentColor(item.agent)}18`,
              color: item.shared ? '#2457c5' : agentColor(item.agent),
            }}
          >
            {item.shared ? '统一' : agentShort(item.agent)}
          </span>
        </button>
      );
    }

    const isCollapsed = !isSearching && Boolean(collapsedBundles[item.uid]);
    const isParentSelected = selectedUid === item.uid;
    const hasSelectedChild = node.children.some((c) => c.uid === selectedUid);
    const memberAgents = Array.from(new Set(node.children.map((c) => c.agent)));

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
            {isCollapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
          </button>
          <button
            type="button"
            className="bundle-select-btn"
            onClick={() => setSelectedUid(item.uid)}
            title={`${item.title}\n统一会话 · 包含 ${node.children.length} 个 Agent 会话 · ${formatRelativeTime(node.sortUpdatedAt)}`}
          >
            <span className="thread-title">{item.title}</span>
            <span className="bundle-badges">
              {isCollapsed && (
                <span className="bundle-dots" aria-hidden="true">
                  {memberAgents.map((ag) => (
                    <span key={ag} className="bundle-dot" style={{ background: agentColor(ag) }} />
                  ))}
                </span>
              )}
              <span
                className="agent-tag-mini"
                style={{
                  background: '#e0eaff',
                  color: '#2457c5',
                }}
              >
                统一
              </span>
            </span>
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
                <span className="thread-title">{child.title}</span>
                <span
                  className="agent-tag-mini"
                  style={{
                    background: `${agentColor(child.agent)}18`,
                    color: agentColor(child.agent),
                  }}
                >
                  {agentShort(child.agent)}
                </span>
              </button>
            ))}
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="codex-shell">
      {/* Left Sidebar */}
      <aside className="sidebar sidebar-drag">
        <div className="sidebar-top sidebar-no-drag">
          <div className="brand-btn">
            <span>Session Hub</span>
          </div>
          <div className="sidebar-top-actions">
            <button
              className="ghost-icon-btn"
              title="刷新本机全部 Agent 会话"
              onClick={() => void loadOverview(true)}
              disabled={loading}
            >
              <RefreshCw size={14} className={loading ? 'spin' : ''} />
            </button>
          </div>
        </div>

        <div className="sidebar-controls sidebar-no-drag">
          <button className="new-shared" disabled={creating} onClick={() => void createChat()}>
            <SquarePen size={15} /> 新建统一会话
          </button>
          {chatError && <div className="chat-warning">{chatError}</div>}
          <div className="search-wrap">
            <Search size={13} className="search-icon" />
            <input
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

          <div className="agent-filter-pills">
            <button
              className={`filter-pill ${selectedAgent === 'all' ? 'active' : ''}`}
              onClick={() => setSelectedAgent('all')}
            >
              全部 {sidebarNodes.length}
            </button>
            {filters
              .filter((a) => a.sessionCount > 0 || a.installed)
              .map((ag) => (
                <button
                  key={ag.id}
                  className={`filter-pill ${selectedAgent === ag.id ? 'active' : ''}`}
                  onClick={() => setSelectedAgent(ag.id)}
                >
                  <span className="dot" style={{ background: ag.accentColor }} />
                  {agentShort(ag.id)} {ag.sessionCount}
                </button>
              ))}
          </div>
        </div>

        <div className="sidebar-scroll sidebar-no-drag">
          {groupedThreads.projects.length > 0 && <div className="group-header muted-label">项目</div>}

          {groupedThreads.projects.map(([projectName, threads]) => (
            <div key={projectName} className="group-section">
              <div className="group-header">
                <Folder size={13} strokeWidth={1.8} />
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
            <Plug size={14} />
            <span>通用 MCP 接入任意 Agent</span>
          </button>
        </div>
      </aside>

      {/* Main White Canvas */}
      <main className="main-canvas">
        {!session && !loadingSession && (
          <div className="empty-state">
            <Sparkles size={28} color="#6366f1" />
            <div style={{ fontSize: 15, color: '#18181b', fontWeight: 600 }}>选择一个会话开始查看或跨 Agent 续聊</div>
            <div style={{ maxWidth: 420, fontSize: 13 }}>
              左侧已按项目整理好你本机所有 Agent 会话，点开即可直接看到最新对话，并在底部一键转给其他 Agent 续聊。
            </div>
          </div>
        )}

        {loadingSession && (
          <div className="empty-state">
            <RefreshCw size={22} />
            <div>正在加载会话…</div>
          </div>
        )}

        {session && !loadingSession && (
          <>
            <header className="canvas-topbar">
              <div className="topbar-left">
                <span className="topbar-title">{session.title}</span>
                {session.shared ? <>
                  <span className="shared-badge"><MessagesSquare size={13} />统一会话</span>
                  <span className="workspace-hint" title={session.workspacePath}>{normalizeProjectGroup(session.workspacePath) || session.workspacePath}</span>
                </> : <>
                <span
                  className="agent-tag-mini"
                  style={{
                    background: `${agentColor(session.agent)}1a`,
                    color: agentColor(session.agent),
                  }}
                >
                  {agentFullName(session.agent)}
                </span>
                {session.model && <span className="topbar-sub topbar-model">{session.model}</span>}
                {session.sourceUsage && (
                  <span
                    className="topbar-sub"
                    title="原 Agent 最近一次模型请求上报的上下文 token 用量"
                  >
                    · 原始 {session.sourceUsage.tokens.toLocaleString()}
                    {session.sourceUsage.window ? ` / ${Math.round(session.sourceUsage.window / 1000)}k` : ''} tokens
                  </span>
                )}
                <span className="topbar-sub">
                  · 活跃 {session.activeContext.messages.length} 条（≈{formatChars(session.activeContext.charCount)}）
                </span>
                </>}
              </div>

              <div className="topbar-right">
                {overview?.platform === 'darwin' && session.workspacePath &&
                  <button className="subtle-btn" onClick={() => setCopyOpen(true)} title="将文字问答合并为原生 App 中的独立会话">
                    <CopyPlus size={14}/>原生副本
                  </button>}
                {(session.shared || session.agent === 'codex' || session.agent === 'antigravity' || !!pair) &&
                  <button className={`subtle-btn pair-entry ${pair ? 'health-' + pairHealth(pair) : ''}`} onClick={() => setPairOpen(true)}
                    title={pair ? pairDetails(pair) : "管理原生 App 互通及只读会话来源"}>
                    {pair ? <span className={`health-dot ${pairHealth(pair)}`} /> : <Plug size={13} />}
                    <span>{pair ? pairSummary(pair) : session.shared ? '会话来源' : 'App 互通'}</span>
                  </button>}
                {!session.shared && <button className="subtle-btn shared-entry" disabled={creating}
                  onClick={() => pair ? setSelectedUid(pair.thread) : void createChat(session.uid)} title="保留当前对话，在这里切换 Codex 和 Antigravity">
                  <MessagesSquare size={15} />{creating ? '准备中…' : '统一会话'}
                </button>}
                <div className="seg-group">
                  <button
                    className={`seg-btn ${viewMode === 'chat' ? 'active' : ''}`}
                    onClick={() => setViewMode('chat')}
                  >
                    对话
                  </button>
                  <button
                    className={`seg-btn ${viewMode === 'ir' ? 'active' : ''}`}
                    onClick={() => setViewMode('ir')}
                  >
                    <Code2 size={12} style={{ marginRight: 3, verticalAlign: '-2px' }} />
                    IR
                  </button>
                </div>
                <button
                  className="subtle-btn"
                  onClick={() => void window.sessionHub.revealInFolder(session.sourceFilePath)}
                  title="定位原始会话文件"
                >
                  <FolderOpen size={13} />
                  <span>{session.shared ? '本地记录' : '源文件'}</span>
                </button>
              </div>
            </header>

            <div className="chat-scroll" ref={scrollRef} onScroll={handleScroll}>
              <div className="chat-column">
                {viewMode === 'ir' ? (
                  <pre className="ir-pre">{JSON.stringify(session, (key, value) =>
                    key === 'images' && Array.isArray(value) ? value.map(() => '[本地图片]') : value, 2)}</pre>
                ) : (
                  <>
                    {hiddenEarlierCount > 0 && (
                      <div className="load-more-wrap">
                        <button
                          className="load-more-btn"
                          onClick={() => setVisibleCount((c) => c + PAGE_CHUNK)}
                        >
                          加载更早的 {Math.min(PAGE_CHUNK, hiddenEarlierCount)} 条历史（还有 {hiddenEarlierCount} 条）
                        </button>
                      </div>
                    )}

                    {turns.map(turn => (
                      <ChatTurn key={session.uid + '/' + turn.first.id} turn={turn}
                        agent={turn.first.authorAgent ?? session.agent}
                        author={session.shared ? agentFullName(turn.first.authorAgent ?? session.agent) : undefined}
                        onLinkClick={handleLinkClick} />
                    ))}
                    {session.shared && !session.messages.length && !running && (
                      <div className="chat-welcome">
                        <MessagesSquare size={24} />
                        <strong>在一个会话里切换 Agent</strong>
                        <span>配对已有会话后，即可在这里选择原生 App 发送消息。</span>
                        <span>工作目录 · {session.workspacePath}</span>
                      </div>
                    )}
                    {session.shared && delivery && !delivery.observed &&
                      <div className="turn-item user-turn"><div className="user-bubble">{delivery.request}</div></div>}
                    {session.shared && running && <>
                      <div className="turn-item assistant-turn">
                        <div className="agent-author">{chatNames[running.agent]} · {running.stopping ? '正在停止' : '处理中'}
                          {!!running.tools && ' · ' + running.tools + ' 项工具记录'}</div>
                        <div className="chat-progress">{running.preview || '正在等待回复…'}</div>
                      </div>
                    </>}
                    {session.shared && live?.map(item =>
                      <LiveProgress key={item.agent + item.started} item={item} name={chatNames[item.agent]} />)}
                    <div ref={bottomRef} />
                  </>
                )}
              </div>
            </div>

            {showJumpBottom && viewMode === 'chat' && (
              <button className="jump-bottom-btn" onClick={scrollToBottom} title="跳到最新消息">
                <ArrowDown size={16} />
              </button>
            )}

            {/* Clean Bottom Handoff Dock (solid backing, never bleeds cut text underneath) */}
            {session.shared && <SharedComposer key={session.uid} session={session} available={overview?.chatAgents ?? []}
              pair={pair?.thread === session.uid ? pair : undefined} onPair={() => setPairOpen(true)}
              onUpdate={updateChat} />}
            {!session.shared && pair && !showLegacy ? <div className="paired-dock">
              <button className="subtle-btn pair-entry" onClick={() => setPairOpen(true)}><Plug size={14} />查看互通状态</button>
              <span aria-live="polite">{pairDetails(pair)}</span>
              <button className="subtle-btn" onClick={() => setShowLegacy(true)}>其他发送方式</button>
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
                  <div className="composer-toolbar">
                    <div className="composer-left">
                      {overview?.agents.map((ag) => (
                        <button
                          key={ag.id}
                          className={`target-chip ${targetAgent === ag.id ? 'selected' : ''}`}
                          onClick={() => setTargetAgent(ag.id)}
                          title={ag.continueDescription}
                        >
                          <span className="dot" style={{ background: ag.accentColor }} />
                          {agentShort(ag.id)}
                        </button>
                      ))}
                    </div>

                    <div className="composer-right">
                      <select
                        className="mode-select"
                        value={transferPreset}
                        onChange={(e) => setTransferPreset(e.target.value as TransferPreset)}
                      >
                        <option value="smart">智能接力（默认 · 需求/约束/决策/验证）</option>
                        <option value="active-context">
                          轻量接力（活跃 {session.activeContext.messages.length} 条 · ≈{formatChars(session.activeContext.charCount)}）
                        </option>
                        <option value="full-history">
                          高保真接力（全量 {session.messageCount} 条 + 工具/截图归档）
                        </option>
                        <option value="recent-8">最近 8 轮</option>
                        <option value="recent-20">最近 20 轮</option>
                      </select>

                      <button
                        className="subtle-btn"
                        type="button"
                        onClick={() => setHandoffPreviewOpen(true)}
                        title="发送前查看实际传给目标 Agent 的接力包内容"
                      >
                        <Eye size={13} />
                        <span>预览</span>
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
              将下方配置粘贴到 Antigravity、Codex、Claude Code、Cursor、Windsurf、Cline 等工具的 MCP 配置中，即可在对话框内直接检索并接管其他 Agent 的全部会话：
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
