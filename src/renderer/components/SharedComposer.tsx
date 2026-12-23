import React, { useEffect, useRef, useState } from 'react';
import { ArrowUp, CircleAlert, Eye, Square, X, ExternalLink, RefreshCw } from 'lucide-react';
import { directPrompt, runLabels, type CanonicalSession, type ChatAgent } from '../../shared/ir';
import type { AppLinkStatus, ChatUpdate, DirectModel, DirectStatus } from '../../shared/types';

export const chatNames = { codex: 'Codex', antigravity: 'Antigravity' };
const agents = Object.keys(chatNames) as ChatAgent[];
const aliases = ['pro', 'flash', 'flash_lite'];

function ModelPicker({ value, disabled, onChange }: {
  value: string; disabled: boolean; onChange: (value: string) => void;
}) {
  const [models, setModels] = useState<DirectModel[]>([]);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  async function load(refresh = false) {
    setLoading(true);
    const list = await window.sessionHub.directModels(refresh).catch(() => []);
    if (list.length) setModels(list);
    setFailed(!list.length);
    setLoading(false);
  }
  useEffect(() => { void load(); }, []);
  const missing = value && !aliases.includes(value) && !models.some(m => m.id === value);
  return <div className="model-picker">
    <select aria-label="Antigravity 模型" value={value} disabled={disabled}
      title={value || '未指定模型，由 Antigravity 决定'} onChange={e => onChange(e.target.value)}>
      <option value="">跟随 App</option>
      {missing && <option value={value}>{value} {loading ? '' : '（列表外）'}</option>}
      {!!models.length && <optgroup label="本机 agy 候选 · 以 App 为准">
        {models.filter(m => !aliases.includes(m.id)).map(m =>
          <option key={m.id} value={m.id} title={m.id}>{m.label}</option>)}
      </optgroup>}
      <optgroup label="Antigravity 模型别名">
        {aliases.map(id => <option value={id} key={id}>{id}</option>)}
      </optgroup>
      {loading && <option disabled>正在查询候选模型…</option>}
      {failed && <option disabled>未获取新列表，请检查 agy 登录</option>}
    </select>
    <button className="work-toggle" aria-label="刷新模型列表" disabled={loading || disabled}
      title={failed ? '未获取新列表，请检查本机 agy 安装及登录后重试' : '用 agy models 刷新候选列表'}
      onClick={() => void load(true)}><RefreshCw size={13} className={loading ? 'spin' : ''} /></button>
  </div>;
}

interface Props {
  session: CanonicalSession;
  available: ChatAgent[];
  pair?: AppLinkStatus;
  onPair: () => void;
  onUpdate: (update: ChatUpdate) => void;
}

export function SharedComposer({ session, available, pair, onPair, onUpdate }: Props) {
  const shared = session.shared!;
  const uid = session.uid;
  const [agent, setAgent] = useState<ChatAgent>(shared.selected);
  const [mode, setMode] = useState<'app' | 'desktop' | 'cli'>('app');
  const [connection, setConnection] = useState<DirectStatus>();
  const [choice, setChoice] = useState<{ link: string; model: string }>();
  const direct = mode === 'app';
  const desktop = mode === 'desktop';
  const [openFailed, setOpenFailed] = useState(false);
  const [text, setText] = useState('');
  const [editing, setEditing] = useState(false);
  const [rules, setRules] = useState(shared.constraints ?? '');
  const [preview, setPreview] = useState('');
  const [error, setError] = useState('');
  const [snapshot, setSnapshot] = useState<ChatUpdate>();
  const [sending, setSending] = useState(false);
  const offset = useRef(shared.count);
  const version = useRef(0);
  const alive = useRef(false);
  const running = snapshot?.running;
  const waiting = snapshot?.desktop;
  const delivery = snapshot?.direct;
  const busy = !!running || sending || !!waiting || !!delivery;
  const binding = shared.bindings[agent];
  const failure = snapshot?.failure;
  const ready = agent === 'codex' ? connection?.codex : connection?.online;
  const picking = direct && agent === 'antigravity' && !!pair;
  const model = picking && choice?.link === pair.id ? choice.model : undefined;
  const installed = direct ? !!pair && !!ready && (!model || connection?.modelSelection) : desktop || available.includes(agent);
  const target = pair?.[agent];
  const lastModel = React.useMemo(() => {
    if (!target) return;
    const origin = agent + ':' + target.id;
    for (let i = session.messages.length - 1; i >= 0; i--) {
      const m = session.messages[i];
      if (m.role === 'assistant' && m.model && !m.mirrored &&
          (m.nativeOrigin === origin || (!m.nativeOrigin && !m.authorAgent && shared.sourceUid === origin))) return m.model;
    }
  }, [session.messages, agent, target?.id, shared.sourceUid]);
  const refreshDirect = () => window.sessionHub.directStatus().then(s => {
    if (alive.current) setConnection(s);
  }).catch(e => setError(String(e)));
  const last = shared.lastRun;
  const dirty = rules !== (shared.constraints ?? '');
  async function saveRules() {
    setSending(true);
    setError('');
    try {
      await window.sessionHub.saveConstraints(uid, rules);
      const update = await window.sessionHub.syncChat(uid, offset.current);
      apply(update);
      setRules(update.shared.constraints ?? '');
      setEditing(false);
    } catch (e) { setError(String(e)); }
    finally { setSending(false); }
  }

  function apply(update: ChatUpdate) {
    if (!alive.current || update.uid !== uid || update.offset !== offset.current) return;
    offset.current = update.shared.count;
    if (update.desktop) {
      setMode('desktop');
      setAgent(update.desktop);
    } else if (update.direct) {
      setMode('app');
      setAgent(update.direct.agent);
    } else if (update.running) setMode('cli');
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
          if (update.direct) delay = 850;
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
  }, [uid, !!running, !!delivery]);

  useEffect(() => {
    const close = (e: KeyboardEvent) => { if (e.key === 'Escape') setPreview(''); };
    window.addEventListener('keydown', close);
    return () => window.removeEventListener('keydown', close);
  }, []);

  useEffect(() => {
    if (!direct || !pair) return;
    void refreshDirect();
    const check = setInterval(refreshDirect, 3000);
    return () => clearInterval(check);
  }, [direct, pair?.id]);

  async function send(reset = false) {
    const request = text.trim();
    if (!request || busy || !installed || dirty) return;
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
      const update = direct
        ? await window.sessionHub.sendDirect(uid, pair!.id, agent, request, offset.current, model || undefined)
        : await window.sessionHub.sendChat(uid, agent, request, offset.current, reset);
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

  const behind = binding ? shared.count - binding.through : 0;
  const hint = direct ? '' : desktop ? '复制后在官方应用粘贴发送' : !installed ? '需要安装并登录对应 CLI' :
    running ? (running.stopping ? '正在停止…' : chatNames[running.agent] + ' 正在处理…') :
    !binding ? (session.messageCount ? '首次连接时同步智能摘要和近期对话' : '在当前项目中开始对话') :
    behind ? '发送时同步 ' + behind + ' 条新消息' : '沿用当前会话';

  return <div className="composer-dock">
    <div className="composer-inner">
      <div className="work-state">
        <button className="work-toggle" aria-expanded={editing} onClick={() => setEditing(v => !v)} disabled={editing && dirty}>
          {editing ? '收起工作状态' : '工作状态'} · {dirty ? '约束待保存' : shared.constraints ? '已固定约束' : '添加约束'}
        </button>
        <span>{direct ? !pair ? '原生会话 · 尚未配对' :
          [(agent === 'codex' ? '跟随 Codex 会话模型' : 'Antigravity 原生会话'), lastModel && '上次记录 ' + lastModel].filter(Boolean).join(' · ')
          : last ? chatNames[last.agent] + ' · ' + runLabels[last.status] + ' · ' + last.tools + ' 项工具记录'
          : '执行记录保存在本机'}</span>
      </div>
      {editing && <div className="work-panel">
        {last && <div className="work-facts">
          {last.writes.length > 0 && <div>写入操作涉及 {last.writes.join('、')}</div>}
          {last.git && <div>结束时 Git 工作区（含已有改动，最多显示 40 项）{last.git.join('、') || '干净'}</div>}
          {shared.lastTest && <div>{shared.lastTest}</div>}
          {last.error && <div className="run-error">{last.error}</div>}
        </div>}
        <textarea maxLength={3000} rows={2} aria-label="固定约束" placeholder="固定目标和约束，随这个会话的每次提问传入…"
          value={rules} disabled={busy} onChange={e => setRules(e.target.value)} />
        <div className="work-actions">
          <span>{rules.length} / 3000</span>
          <button className="subtle-btn" disabled={busy} onClick={() => {setRules(shared.constraints ?? ''); setEditing(false);}}>取消</button>
          <button className="subtle-btn" disabled={busy || !dirty} onClick={() => void saveRules()}>保存约束</button>
        </div>
      </div>}
      {direct && <div className="direct-info">
        {pair && target ? <>
          <span className={'dot ' + agent} />
          <strong>{chatNames[agent]}</strong>
          <span className="direct-name" title={target.title + ' · ' + target.id}>{target.title}</span>
          <code>{target.id.slice(-6)}</code>
          <span role="status" className={ready ? 'direct-ready' : ''}>
            {delivery ? delivery.state === 'seen' ? '已收到 · 等待回复' : delivery.state === 'queued' ? '已排队 · 等待接收' :
              delivery.state === 'unknown' ? '待核对' : '投递中…' :
              !connection ? '检测中…' : ready ? (agent === 'codex' ? '可投递' : '已连接') : '未连接'}
          </span>
          <button className="work-toggle" onClick={() => void window.sessionHub.openDirect(uid, pair.id, agent)
            .catch(e => setError(String(e)))}>{agent === 'codex'
              ? (delivery ? '打开 Codex 会话 ↗' : '在 Codex 切换模型 ↗') : '打开 App'}</button>
        </> : <>
          <span>选择同一项目的两个已有会话，消息只发给选中的 App。</span>
          <button className="work-toggle" onClick={onPair}>配对已有会话</button>
        </>}
      </div>}
      {picking && connection?.online && !connection.modelSelection && !busy && <div className="chat-warning">
        <span>当前组件只支持跟随 App。更新后请在 Automations 关闭再开启 Session Hub Direct。</span>
        <button className="subtle-btn" onClick={() => void window.sessionHub.installDirect()
          .then(refreshDirect).catch(e => setError(String(e)))}>更新直连组件</button>
      </div>}
      {direct && pair && !delivery && connection && !ready && <div className="chat-warning">
        {agent === 'codex' ? <span>未找到支持 queue 的 Codex。请检查桌面版安装。</span> : <>
          <span>{connection.installed ? '请在 Antigravity → Automations 开启 Session Hub Direct，连接后可发送。'
            : '首次直连需安装本地组件，然后在 Antigravity → Automations 启用。'}</span>
          {!connection.installed && <button className="subtle-btn install-direct" onClick={() =>
            void window.sessionHub.installDirect().then(refreshDirect).catch(e => setError(String(e)))}>安装直连组件</button>}
        </>}
      </div>}
      {delivery && <div className={delivery.issue ? 'chat-warning' : 'direct-wait'} role="status">
        <span>{delivery.issue || '回复将自动同步。停止等待不会撤销投递或停止 App。'}</span>
        <button className="subtle-btn" onClick={async () => {
          try {
            await window.sessionHub.dismissDirect(uid, delivery.id);
            apply(await window.sessionHub.syncChat(uid, offset.current));
          } catch (e) { setError(String(e)); }
        }}>停止等待</button>
      </div>}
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
          setText(failure.request);
          setError('');
        }}>恢复输入</button>}
      </div>}
      <div className="composer-box">
        <textarea className="composer-input shared-input" aria-label="统一会话消息" rows={2}
          placeholder={direct ? '发给 ' + chatNames[agent] + ' 原生会话，Shift + Enter 换行' : desktop ? '输入要带到官方桌面端的消息…' : '发给 ' + chatNames[agent] + '，Shift + Enter 换行'}
          disabled={sending} value={text} onChange={e => setText(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void send();
            }
          }} />
        <div className="composer-toolbar">
          <div className="composer-left">
            {agents.map(id => <button key={id} className={'target-chip ' + (id === agent ? 'selected' : '')}
              title={direct ? pair?.[id].title || '配对后直连' : desktop ? '在官方桌面端继续' : available.includes(id) ? shared.bindings[id]?.nativeId ?? '首次发送时建立连接' : '未找到 CLI'}
              aria-pressed={id === agent} disabled={busy || (mode === 'cli' && !available.includes(id))} onClick={() => setAgent(id)}>
              <span className={'dot ' + id} />{chatNames[id]}
            </button>)}
          </div>
          {picking && (connection?.modelSelection || model || delivery?.model) &&
            <ModelPicker value={delivery ? delivery.model ?? '' : model ?? ''} disabled={busy}
              onChange={value => setChoice({ link: pair.id, model: value })} />}
          <select className="mode-select" aria-label="交互方式" disabled={busy}
            value={mode} onChange={e => {
              const next = e.target.value as typeof mode;
              if (next === 'cli' && !available.includes(agent) && available.length) setAgent(available[0]);
              setMode(next);
              setError('');
            }}>
            <option value="app">App 直连</option>
            <option value="desktop">手动复制到 App</option>
            <option value="cli">窗口内直聊（CLI）</option>
          </select>
          {!direct && !waiting && <span className="chat-sync" role="status">{hint}</span>}
          <div className="composer-right">
            {!busy && <button className="subtle-btn" disabled={dirty || (direct && !pair)} onClick={() => direct
              ? setPreview(directPrompt(text || '（待输入）', shared.constraints))
              : void window.sessionHub.previewChat(uid, agent, text, desktop)
              .then(setPreview).catch(e => setError(String(e)))}><Eye size={13} />预览</button>}
            {mode === 'cli' && failure && binding && !busy && <button className="subtle-btn" disabled={!text.trim() || dirty}
              title="创建新的原生会话，重新载入共享历史并发送输入框中的消息" onClick={() => void send(true)}>重新连接并发送</button>}
            {running ? <button className="send-circle-btn stop-chat" disabled={running.stopping}
              onClick={() => void window.sessionHub.stopChat(uid).catch(e => setError(String(e)))}>
              <Square size={12} fill="currentColor" />停止
            </button> : <button className="send-circle-btn" disabled={!text.trim() || busy || !installed || dirty}
              onClick={() => void send()}>{desktop ? <><ExternalLink size={14} />复制并打开</> : <><ArrowUp size={14} />发送</>}</button>}
          </div>
        </div>
      </div>
    </div>
    {preview && <div className="modal-backdrop" onClick={() => setPreview('')}>
      <div className="doc-modal-card" role="dialog" aria-label="同步预览" onClick={e => e.stopPropagation()}>
        <div className="doc-modal-header">
          <div>
            <div className="doc-modal-title">发给 {chatNames[agent]}{direct && ' · ' + (model || '跟随 App')} · 约 {preview.length.toLocaleString()} 字</div>
            <div className="doc-modal-path">{direct ? '发送到 ' + target?.title + '。已启用的原生钩子可另外补充上下文。' : desktop ? '桌面端使用独立接力包，长内容会复制为本地文件引用。请保留开头的同步标记。' : '仅显示本次新增输入。发送前会再次同步，超长内容可通过本地文件传递。'}</div>
          </div>
          <button className="ghost-icon-btn" aria-label="关闭" onClick={() => setPreview('')}><X size={15} /></button>
        </div>
        <div className="doc-modal-body chat-progress">{preview}</div>
      </div>
    </div>}
  </div>;
}
