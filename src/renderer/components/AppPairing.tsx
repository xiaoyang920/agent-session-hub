import React, { useEffect, useState } from 'react';
import { ArrowLeftRight, X } from 'lucide-react';
import type { CanonicalSession, ChatAgent } from '../../shared/ir';
import type { AppLinkStatus, HubOverview } from '../../shared/types';
import { chatNames } from './SharedComposer';

const agents: ChatAgent[] = ['codex', 'antigravity'];
export function findPair(links: AppLinkStatus[], session: CanonicalSession) {
  const uid = session.shared?.sourceUid ?? session.uid;
  return links.find(l => l.thread === session.uid || agents.some(a => uid === a + ':' + l[a].id));
}

export function pairSummary(pair: AppLinkStatus) {
  const { nativeSync: native, status } = pair;
  if (native?.error) return '写入暂停';
  if (status.codex.error || status.antigravity.error) return '钩子异常';
  if (native) {
    const n = native.pending.codex + native.pending.antigravity;
    return n ? n + ' 轮待写入' : native.checking ? '正在核对' : '原生队列为空';
  }
  const n = (status.codex.pending ?? 0) + (status.antigravity.pending ?? 0);
  if (n) return n + ' 条待传入';
  if (agents.some(a => status[a].pending === undefined)) return '待核对';
  if (!status.codex.seen || !status.antigravity.seen) return '钩子待触发';
  return '静默接力';
}

export function pairDetails(pair: AppLinkStatus) {
  const native = pair.nativeSync;
  const error = native?.error || pair.status.codex.error || pair.status.antigravity.error;
  if (error) return error;
  const counts = agents.map(a => {
    const count = native ? native.pending[a] : pair.status[a].pending;
    return chatNames[a] + ' ' + (count === undefined ? '待核对' : count + (native ? ' 轮' : ' 条'));
  });
  return (native ? '待写入 · ' : '待传入 · ') + counts.join('  /  ') + (native?.checking ? ' · 正在核对' : '');
}

function describe(state: AppLinkStatus['status'][ChatAgent], agent: ChatAgent) {
  if (state.error) return state.error;
  const pending = state.pending === undefined ? '待核对' : '待传入 ' + state.pending + ' 条摘录';
  if (!state.seen) return pending + (agent === 'codex' ? ' · 等待在设置 → Hooks 授权后首次提问' : ' · 等待首次提问');
  if (!state.injected) return pending + ' · 钩子已运行，暂无输出记录';
  const result = state.replied ? '回复包含批次号' : state.recorded ? '日志已记录' : '钩子已输出，接收待核实';
  return [pending, result, state.batch, state.count && state.count + ' 条', new Date(state.injected).toLocaleString()].filter(Boolean).join(' · ');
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
  const native = pair?.nativeSync;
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
  const [confirm, setConfirm] = useState(false);
  async function toggleNative() {
    if (!pair) return;
    setBusy(true);
    setError('');
    try {
      setLinks(await window.sessionHub.setNativeSync(pair.id, !native));
      setConfirm(false);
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
      <header><h3><ArrowLeftRight size={17} />App 互通</h3>
        <button className="subtle-btn" aria-label="关闭" disabled={busy} onClick={close}><X size={14} /></button>
      </header>
      <p className="pair-path">{workspace || '当前会话缺少项目目录，请先在原生 App 打开项目。'}</p>
      {thread && <details className="mirror-link source-manager" open={!!session.shared && !pair}>
        <summary>更多会话来源 · 只读 {followed.length}</summary>
        <p>关联同项目的 Claude Code 或 Gemini CLI。首次汇入最近 12 条文字，打开统一会话时跟进新增内容。移除后保留已汇入的记录。</p>
        <p>仅在 Hub 合并，不向原生 App 推送。使用 Hub 发送或导出时，内容可随历史一同传出。</p>
        {followed.map(uid => <div key={uid}><span>{label(uid)}</span>
          <button className="subtle-btn" disabled={busy} onClick={() => void follow(uid, false)}>移除</button></div>)}
        <div className="pair-end"><select aria-label="添加只读来源" value={extra} disabled={busy}
          onChange={e => setExtra(e.target.value)}>
          <option value="">{choices.length ? '选择会话' : '暂无可关联的同项目会话'}</option>
          {choices.map(s => <option key={s.uid} value={s.uid}>{label(s.uid)}</option>)}
        </select>
        <button className="subtle-btn" disabled={busy || !extra} onClick={() => void follow(extra, true)}>添加</button></div>
      </details>}
      {!native && <p>在原生 App 提问时，钩子静默传入对端的近期摘录。不会代发用户消息或单独请求模型。</p>}
      {agents.map(agent => {
        const options = overview.sessions.filter(s => !s.shared && s.agent === agent && workspace &&
          s.workspacePath === workspace && s.userMessageCount > 0 && !links.some(l => l[agent].id === s.nativeId));
        const state = pair?.status[agent];
        return <div key={agent} className="pair-end">
          <strong><span className={'dot ' + agent} />{pair && (agent === 'codex' ? 'Antigravity → ' : 'Codex → ')}{chatNames[agent]}</strong>
          {pair && state ? <>
            <div>{pair[agent].title} · {pair[agent].id.slice(-8)}</div>
            <small className={state.error ? 'handoff-error' : ''}>{describe(state, agent)}</small>
            {native && <div className="sync-progress">
              <span>已写入 <b>{native.written[agent]}</b> 轮</span>
              <span>待写入 <b>{native.pending[agent]}</b> 轮</span>
              <span>{native.error ? '暂停写入' : native.checking ? '正在核对' : !native.pending[agent] ? '队列为空'
                : native.waiting?.[agent] === 'turn' ? '等待当前问答结束'
                : native.waiting?.[agent] === 'app' ? '等待 ' + chatNames[agent] + ' 退出' : '等待安全检查'}</span>
            </div>}
          </> : <select aria-label={chatNames[agent] + ' 原生会话'} disabled={busy || source.startsWith(agent + ':')}
              value={selected[agent]} onChange={e => setSelected({ ...selected, [agent]: e.target.value })}>
              <option value="">{options.length ? '选择同项目的对话' : '未找到可配对的对话'}</option>
              {options.map(s => <option value={s.uid} key={s.uid}>
                {s.title.slice(0, 58)} · {new Date(s.updatedAt).toLocaleDateString()} · {s.nativeId.slice(-8)}
              </option>)}
            </select>}
        </div>;
      })}
      {pair && overview.platform === 'darwin' && <div className="mirror-link">
        <strong>原会话增量同步 · 实验功能</strong>
        <p>保持 Hub 运行。仅同步开启后完成的文字问答。目标 App 运行时，钩子可静默传入待写入的近期内容。完全退出目标 App（⌘Q）后，Hub 会备份并追加到原会话。已写入仅表示本地文件已更新。</p>
        {native ? <>
          {native.error && <p className="handoff-error" role="alert">{native.error}</p>}
          <p>{native.lastWrite && '最近写入 ' + new Date(native.lastWrite).toLocaleString() + '。'}关闭会取消排队，保留已写入内容，继续使用静默接力。</p>
          <button className="subtle-btn" disabled={busy} onClick={() => void toggleNative()}>关闭原会话同步</button>
        </> : confirm ? <>
          <p className="handoff-error">将修改以上两条原始会话，内容可能随下一次请求发送给另一家模型服务。客户端升级可能影响兼容性。每端仅保留最近一次写入前的备份。</p>
          <div><button className="subtle-btn" disabled={busy} onClick={() => setConfirm(false)}>取消</button>
            <button className="subtle-btn" disabled={busy} onClick={() => void toggleNative()}>确认开启并允许写入</button></div>
        </> : <button className="subtle-btn" disabled={busy} onClick={() => setConfirm(true)}>开启原会话增量同步</button>}
      </div>}
      {pair && panel && <div className="mirror-link">
        <strong>双端记录 · 本机只读</strong>
        <p>在两个 App 的侧栏中各打开一次这个地址。Hub 运行期间会自动更新，地址仅供本机使用，请勿分享。</p>
        <div><input readOnly aria-label="双端记录地址" onFocus={e => e.currentTarget.select()} value={panel} />
          <button className="subtle-btn" onClick={async () => {
            await window.sessionHub.copyText(panel);
            setCopied(true);
            setTimeout(() => setCopied(false), 1800);
          }}>{copied ? '已复制' : '复制地址'}</button></div>
      </div>}
      {pair ? <p>摘录随下一次提问传入。钩子输出和磁盘写入均无法确认窗口已显示。断开互通后保留已汇入的内容，单独添加的只读来源仍保留。</p>
        : <>
          <p>找不到对话时，在对应 App 的同一目录新建会话并发一条消息，然后刷新列表。</p>
          <p>配对会在两端用户级 hooks.json 中注册本地 Node.js 脚本，并把最近对话汇入统一会话。配对的用户消息和助手回复会进入另一家服务的模型上下文，请确认可以共享。</p>
        </>}
      {error && <div role="alert" className="handoff-error">{error}</div>}
      <footer>{pair ? <>
        <button className="subtle-btn unlink-apps" disabled={busy} onClick={() => void change()}>断开互通</button>
        <button className="send-circle-btn" disabled={busy} onClick={() => openThread(pair.thread)}>查看统一会话</button>
      </> : <>
        <button className="subtle-btn" disabled={busy} onClick={() => void refresh()}>刷新列表</button>
        <button className="send-circle-btn link-apps" disabled={busy || !workspace || !selected.codex || !selected.antigravity}
          onClick={() => void change()}>{busy ? '正在配对…' : '配对并安装钩子'}</button>
      </>}</footer>
    </section>
  </div>;
}
