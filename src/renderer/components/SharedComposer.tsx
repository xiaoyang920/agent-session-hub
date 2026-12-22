import React, { useEffect, useRef, useState } from 'react';
import { ArrowUp, CircleAlert, Eye, Square, X, ExternalLink } from 'lucide-react';
import type { CanonicalSession, ChatAgent } from '../../shared/ir';
import type { ChatUpdate } from '../../shared/types';

export const chatNames = { codex: 'Codex', antigravity: 'Antigravity' };
const agents = Object.keys(chatNames) as ChatAgent[];

interface Props {
  session: CanonicalSession;
  available: ChatAgent[];
  monitorOnly?: boolean;
  onUpdate: (update: ChatUpdate) => void;
}

export function SharedComposer({ session, available, onUpdate, monitorOnly }: Props) {
  const shared = session.shared!;
  const uid = session.uid;
  const [agent, setAgent] = useState<ChatAgent>(shared.selected);
  const [desktop, setDesktop] = useState(() =>
    localStorage.getItem('hub-desktop-mode') === 'yes' || !available.includes(shared.selected));
  const [openFailed, setOpenFailed] = useState(false);
  const [text, setText] = useState('');
  const [preview, setPreview] = useState('');
  const [error, setError] = useState('');
  const [snapshot, setSnapshot] = useState<ChatUpdate>();
  const [sending, setSending] = useState(false);
  const offset = useRef(shared.count);
  const version = useRef(0);
  const alive = useRef(false);
  const running = snapshot?.running;
  const waiting = snapshot?.desktop;
  const busy = !!running || sending || !!waiting;
  const binding = shared.bindings[agent];
  const failure = snapshot?.failure;
  const installed = desktop || available.includes(agent);

  function apply(update: ChatUpdate) {
    if (!alive.current || update.uid !== uid || update.offset !== offset.current) return;
    offset.current = update.shared.count;
    if (update.desktop) {
      setDesktop(true);
      setAgent(update.desktop);
    } else if (update.running) setDesktop(false);
    setSnapshot(update);
    onUpdate(update);
  }

  useEffect(() => {
    alive.current = true;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      const current = version.current;
      let delay = 2500;
      try {
        const update = await window.sessionHub.syncChat(uid, offset.current);
        if (current === version.current && alive.current) {
          apply(update);
          if (update.running) {
            setAgent(update.running.agent);
            delay = 500;
          }
        }
      } catch (e) {
        if (alive.current) setError(String(e));
      }
      if (alive.current) timer = setTimeout(poll, delay);
    }
    if (running) timer = setTimeout(poll, 400);
    else void poll();
    return () => {
      alive.current = false;
      clearTimeout(timer);
      version.current++;
    };
  }, [uid, !!running]);

  useEffect(() => {
    const close = (e: KeyboardEvent) => { if (e.key === 'Escape') setPreview(''); };
    window.addEventListener('keydown', close);
    return () => window.removeEventListener('keydown', close);
  }, []);

  async function send(reset = false) {
    const request = text.trim();
    if (!request || busy || !installed) return;
    version.current++;
    setSending(true);
    setError('');
    try {
      if (desktop) {
        const launched = await window.sessionHub.openDesktopChat(uid, agent, request);
        setOpenFailed(!launched);
        const state = await window.sessionHub.syncChat(uid, offset.current);
        version.current++;
        apply(state);
        setText('');
        return;
      }
      const update = await window.sessionHub.sendChat(uid, agent, request, offset.current, reset);
      if (!alive.current) return;
      version.current++;
      apply(update);
      setText('');
    } catch (e) {
      setError(String(e));
    } finally {
      setSending(false);
    }
  }

  if (monitorOnly && !busy) {
    return error || shared.warning ? <div className="chat-warning" role="alert">{error || shared.warning}</div> : null;
  }

  const behind = binding ? shared.count - binding.through : 0;
  const hint = desktop ? '复制后在官方应用粘贴发送' : !installed ? '需要安装并登录对应 CLI' :
    running ? (running.stopping ? '正在停止…' : chatNames[running.agent] + ' 正在处理…') :
    !binding ? (session.messageCount ? '首次连接时同步智能摘要和近期对话' : '在当前项目中开始对话') :
    behind ? '发送时同步 ' + behind + ' 条新消息' : '已同步至最新消息';

  return <div className="composer-dock">
    <div className="composer-inner">
      {waiting && <div className="chat-warning" role="status">
        <span>{openFailed ? '内容已复制，请手动打开应用。' : '已复制。'}请在 {chatNames[waiting]} 的同一项目中新建对话，粘贴并发送。正在等待本地回复记录。</span>
        <button className="subtle-btn" onClick={async () => {
          try {
            await window.sessionHub.cancelDesktopChat(uid);
            apply(await window.sessionHub.syncChat(uid, offset.current));
          } catch (e) { setError(String(e)); }
        }}>停止等待</button>
      </div>}
      {!waiting && (error || shared.warning || failure) && <div className="chat-warning" role="alert">
        <CircleAlert size={14} />
        <span>{error || failure?.error || shared.warning}</span>
        {failure && !busy && <button className="subtle-btn" onClick={() => {
          setAgent(shared.selected);
          setText(failure.request);
          setError('');
        }}>恢复输入</button>}
      </div>}
      <div className="composer-box">
        <textarea className="composer-input shared-input" aria-label="统一会话消息" rows={2}
          placeholder={desktop ? '输入要带到官方桌面端的消息…' : '发给 ' + chatNames[agent] + '，Shift + Enter 换行'}
          value={text} onChange={e => setText(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void send();
            }
          }} />
        <div className="composer-toolbar">
          <div className="composer-left">
            {agents.map(id => <button key={id} className={'target-chip ' + (id === agent ? 'selected' : '')}
              title={desktop ? '在官方桌面端继续' : available.includes(id) ? shared.bindings[id]?.nativeId ?? '首次发送时建立连接' : '未找到 CLI'}
              aria-pressed={id === agent} disabled={busy || (!desktop && !available.includes(id))} onClick={() => setAgent(id)}>
              <span className={'dot ' + id} />{chatNames[id]}
            </button>)}
          </div>
          <select className="mode-select" aria-label="交互方式" disabled={busy}
            value={desktop ? 'desktop' : 'cli'} onChange={e => {
              const next = e.target.value === 'desktop';
              setDesktop(next);
              localStorage.setItem('hub-desktop-mode', next ? 'yes' : 'no');

            }}>
            <option value="desktop">手动复制到 App</option>
            <option value="cli">窗口内直聊（CLI）</option>
          </select>
          {!waiting && <span className="chat-sync" role="status">{hint}</span>}
          <div className="composer-right">
            {!busy && <button className="subtle-btn" onClick={() => void window.sessionHub.previewChat(uid, agent, text, desktop)
              .then(setPreview).catch(e => setError(String(e)))}><Eye size={13} />预览</button>}
            {!desktop && failure && binding && !busy && <button className="subtle-btn" disabled={!text.trim()}
              title="创建新的原生会话，重新载入共享历史并发送输入框中的消息" onClick={() => void send(true)}>重新连接并发送</button>}
            {running ? <button className="send-circle-btn stop-chat" disabled={running.stopping}
              onClick={() => void window.sessionHub.stopChat(uid).catch(e => setError(String(e)))}>
              <Square size={12} fill="currentColor" />停止
            </button> : <button className="send-circle-btn" disabled={!text.trim() || busy || !installed}
              onClick={() => void send()}>{desktop ? <><ExternalLink size={14} />复制并打开</> : <><ArrowUp size={14} />发送</>}</button>}
          </div>
        </div>
      </div>
    </div>
    {preview && <div className="modal-backdrop" onClick={() => setPreview('')}>
      <div className="doc-modal-card" role="dialog" aria-label="同步预览" onClick={e => e.stopPropagation()}>
        <div className="doc-modal-header">
          <div>
            <div className="doc-modal-title">发给 {chatNames[agent]} · 约 {preview.length.toLocaleString()} 字</div>
            <div className="doc-modal-path">{desktop ? '桌面端使用独立接力包，长内容会复制为本地文件引用。请保留开头的同步标记。' : '仅显示本次新增输入。发送前会再次同步，超长内容可通过本地文件传递。'}</div>
          </div>
          <button className="ghost-icon-btn" aria-label="关闭" onClick={() => setPreview('')}><X size={15} /></button>
        </div>
        <div className="doc-modal-body chat-progress">{preview}</div>
      </div>
    </div>}
  </div>;
}
