import React, { useEffect, useState } from 'react';
import { ArrowLeftRight, Check, Copy, Folder, X } from 'lucide-react';
import type { CanonicalSession, ChatAgent } from '../../shared/ir';
import type { AppLinkStatus, HubOverview } from '../../shared/types';
import { chatNames } from './SharedComposer';

const agents: ChatAgent[] = ['codex', 'antigravity'];
export function findPair(links: AppLinkStatus[], session: CanonicalSession) {
  const uid = session.shared?.sourceUid ?? session.uid;
  return links.find(l => l.thread === session.uid || agents.some(a => uid === a + ':' + l[a].id));
}

export function pairHealth(pair: AppLinkStatus): 'error' | 'pending' | 'ready' {
  const { status } = pair;
  if (status.codex.error || status.antigravity.error) return 'error';
  const n = (status.codex.pending ?? 0) + (status.antigravity.pending ?? 0);
  if (n > 0 || agents.some(a => status[a].pending === undefined) || !status.codex.seen || !status.antigravity.seen) {
    return 'pending';
  }
  return 'ready';
}

export function pairSummary(pair: AppLinkStatus) {
  const { status } = pair;
  if (status.codex.error || status.antigravity.error) return '钩子异常';
  const n = (status.codex.pending ?? 0) + (status.antigravity.pending ?? 0);
  if (n) return n + ' 条待传入';
  if (agents.some(a => status[a].pending === undefined)) return '待核对';
  if (!status.codex.seen || !status.antigravity.seen) return '钩子待触发';
  return '静默接力';
}

export function pairDetails(pair: AppLinkStatus) {
  const error = pair.status.codex.error || pair.status.antigravity.error;
  if (error) return error;
  const counts = agents.map(a => {
    const count = pair.status[a].pending;
    return chatNames[a] + ' ' + (count === undefined ? '待核对' : count + ' 条');
  });
  return '待传入 · ' + counts.join('  /  ');
}

function describe(state: AppLinkStatus['status'][ChatAgent], agent: ChatAgent) {
  if (state.error) return state.error;
  if (!state.seen) return agent === 'codex' ? '等待在 Codex 设置 → Hooks 授权后首次提问' : '等待首次提问后触发钩子';
  if (!state.injected) return '钩子已就绪，暂无输出记录';
  const result = state.replied ? '已确认回复批次号' : state.recorded ? '原生日志已记录' : '钩子已输出，待核实';
  return [result, state.batch, state.count && state.count + ' 条', new Date(state.injected).toLocaleString()].filter(Boolean).join(' · ');
}

interface Props {
  session: CanonicalSession;
  overview: HubOverview;
  refresh: () => Promise<void>;
  openThread: (uid: string) => void;
  close: () => void;
}

export function AppPairing({ session, overview, refresh, openThread, close }: Props) {
  const source = session.shared?.sourceUid ?? session.uid;
  const [selected, setSelected] = useState(() => ({
    codex: source.startsWith('codex:') ? source : '',
    antigravity: source.startsWith('antigravity:') ? source : '',
  }));
  const [panel, setPanel] = useState('');
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [links, setLinks] = useState(overview.appLinks);
  const pair = findPair(links, session);
  const workspace = session.workspacePath;
  const [extra, setExtra] = useState('');
  const thread = pair?.thread ?? (session.shared ? session.uid : undefined);
  const followed = overview.sessions.find(s => s.uid === thread)?.shared?.followed ?? [];
  const choices = overview.sessions.filter(s => !s.shared && workspace && s.workspacePath === workspace &&
    (s.agent === 'claude-code' || s.agent === 'gemini-cli') && s.userMessageCount > 0 &&
    !overview.sessions.some(item => item.shared?.sourceUid === s.uid || item.shared?.followed?.includes(s.uid)));
  const label = (uid: string) => {
    const s = overview.sessions.find(item => item.uid === uid);
    return (uid.startsWith('claude-code:') ? 'Claude Code' : 'Gemini CLI') + ' · ' +
      (s ? s.title.slice(0, 45) : '记录暂不可读') + ' · ' + uid.slice(-6);
  };
  async function follow(uid: string, enabled: boolean) {
    if (!thread) return;
    setBusy(true);
    setError('');
    try {
      await window.sessionHub.followSource(thread, uid, enabled);
      setExtra('');
      await refresh();
    } catch (e) { setError(String(e)); }
    finally { setBusy(false); }
  }
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !busy) close(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [busy, close]);
  useEffect(() => {
    if (!pair || busy) return;
    void window.sessionHub.panelUrl(pair.id).then(setPanel).catch(e => setError(String(e)));
    const timer = setInterval(() => {
      void window.sessionHub.listAppLinks().then(setLinks).catch(e => setError(String(e)));
    }, 2500);
    return () => clearInterval(timer);
  }, [pair?.id, busy]);

  async function change() {
    setBusy(true);
    setError('');
    try {
      const result = pair ? await window.sessionHub.unlinkApps(pair.id) :
        await window.sessionHub.linkApps(selected.codex, selected.antigravity, session.shared ? session.uid : undefined);
      setLinks(result);
      await refresh();
      if (pair) close();
    } catch (e) {
      setError(String(e));
      if (pair) {
        setLinks(await window.sessionHub.listAppLinks());
        await refresh();
      }
    }
    finally { setBusy(false); }
  }

  return <div className="modal-backdrop" onClick={() => !busy && close()}>
    <section className="modal-card app-pair" role="dialog" aria-modal="true" aria-label="App 互通"
      onClick={e => e.stopPropagation()}>
      <header className="pair-header">
        <div>
          <h3><ArrowLeftRight size={16} />App 互通</h3>
          <div className="pair-path">
            <Folder size={12} />
            <span>{workspace || '当前会话缺少项目目录，请先在原生 App 打开项目'}</span>
          </div>
        </div>
        <button className="ghost-icon-btn" aria-label="关闭" disabled={busy} onClick={close}><X size={15} /></button>
      </header>

      <p className="pair-lead">
        {pair
          ? '提问时自动带上对端新增对话、执行摘要和已保存的断点。工具详情保存在本机，可按需读取。'
          : '选定同一项目下的 Codex 与 Antigravity 原生会话，配对后可在 Hub 直接发消息。提问时会向对应模型传入对端的对话摘录、工具摘要与本机详情路径。'}
      </p>

      <div className="pair-grid">
        {agents.map(agent => {
          const options = overview.sessions.filter(s => !s.shared && s.agent === agent && workspace &&
            s.workspacePath === workspace && s.userMessageCount > 0 && !links.some(l => l[agent].id === s.nativeId));
          const state = pair?.status[agent];
          const pendingText = state
            ? state.error ? '异常'
              : state.pending === undefined ? '待核对'
              : state.pending > 0 ? '待传入 ' + state.pending + ' 条'
              : state.seen ? '已同步' : '待触发'
            : '';
          const badgeClass = state?.error ? 'error' : state?.pending ? 'warn' : state?.seen ? 'ok' : 'neutral';
          return <div key={agent} className={`pair-end ${pair ? 'pair-card' : ''}`}>
            <div className="pair-end-head">
              <strong>
                <span className={'dot ' + agent} />
                {pair ? (agent === 'codex' ? 'Antigravity → Codex' : 'Codex → Antigravity') : chatNames[agent]}
              </strong>
              {pair && state && <span className={'status-pill ' + badgeClass}>{pendingText}</span>}
            </div>
            {pair && state ? <>
              <div className="pair-session-line">
                <span className="pair-session-title" title={pair[agent].title}>{pair[agent].title}</span>
                <code>{pair[agent].id.slice(-8)}</code>
              </div>
              <small className={state.error ? 'handoff-error' : ''}>{describe(state, agent)}</small>
              {state.trace && <button className="subtle-btn" title={state.trace}
                onClick={() => void window.sessionHub.revealInFolder(state.trace!)}>
                <Folder size={13} />定位最近执行记录
              </button>}
            </> : <select aria-label={chatNames[agent] + ' 原生会话'} disabled={busy || source.startsWith(agent + ':')}
                value={selected[agent]} onChange={e => setSelected({ ...selected, [agent]: e.target.value })}>
                <option value="">{options.length ? '选择同项目的对话' : '未找到可配对的对话'}</option>
                {options.map(s => <option value={s.uid} key={s.uid}>
                  {s.title.slice(0, 58)} · {new Date(s.updatedAt).toLocaleDateString()} · {s.nativeId.slice(-8)}
                </option>)}
              </select>}
          </div>;
        })}
      </div>

      {pair && panel && <div className="mirror-link">
        <div className="mirror-link-head">
          <strong>双端记录 · 本机只读</strong>
          <span className="status-pill neutral">127.0.0.1</span>
        </div>
        <p>可在两个 App 的内置侧栏打开同一地址实时查看合并时间线，仅供本机使用。</p>
        <div className="mirror-copy-row">
          <input readOnly aria-label="双端记录地址" onFocus={e => e.currentTarget.select()} value={panel} />
          <button className="subtle-btn" onClick={async () => {
            await window.sessionHub.copyText(panel);
            setCopied(true);
            setTimeout(() => setCopied(false), 1800);
          }}>{copied ? <><Check size={12} />已复制</> : <><Copy size={12} />复制地址</>}</button>
        </div>
      </div>}

      {thread && <details className="mirror-link source-manager" open={!!session.shared && !pair}>
        <summary>更多会话来源 · 只读 ({followed.length})</summary>
        <p>关联同项目的 Claude Code 或 Gemini CLI 会话，首次汇入最近 12 条文字并自动跟进新内容（仅在 Hub 合并）。</p>
        {followed.map(uid => <div key={uid} className="followed-row"><span>{label(uid)}</span>
          <button className="subtle-btn" disabled={busy} onClick={() => void follow(uid, false)}>移除</button></div>)}
        <div className="pair-end-inline">
          <select aria-label="添加只读来源" value={extra} disabled={busy} onChange={e => setExtra(e.target.value)}>
            <option value="">{choices.length ? '选择同项目会话…' : '暂无可关联的同项目会话'}</option>
            {choices.map(s => <option key={s.uid} value={s.uid}>{label(s.uid)}</option>)}
          </select>
          <button className="subtle-btn" disabled={busy || !extra} onClick={() => void follow(extra, true)}>添加</button>
        </div>
      </details>}

      <p className="pair-footnote">
        {pair
          ? '断开互通仅停止后续同步，已汇入统一会话的历史和单独添加的只读来源都会完整保留。'
          : '找不到对话时，请在对应 App 的同一目录新建会话并发一条消息后刷新列表。配对会在用户级 hooks.json 中注册本地脚本。'}
      </p>

      {error && <div role="alert" className="handoff-error">{error}</div>}

      <footer>{pair ? <>
        <button className="subtle-btn danger-btn unlink-apps" disabled={busy} onClick={() => void change()}>断开互通</button>
        <button className="send-circle-btn" disabled={busy} onClick={() => openThread(pair.thread)}>查看统一会话</button>
      </> : <>
        <button className="subtle-btn" disabled={busy} onClick={() => void refresh()}>刷新列表</button>
        <button className="send-circle-btn link-apps" disabled={busy || !workspace || !selected.codex || !selected.antigravity}
          onClick={() => void change()}>{busy ? '正在配对…' : '配对并安装钩子'}</button>
      </>}</footer>
    </section>
  </div>;
}
