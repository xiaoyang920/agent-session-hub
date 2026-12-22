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
  if (pair.nativeSync) {
    const { pending, error } = pair.nativeSync;
    const n = pending.codex + pending.antigravity;
    return error ? '写入暂停' : n ? n + ' 轮待写入' : '原会话同步已开启';
  }
  const { codex, antigravity } = pair.status;
  if (codex.error || antigravity.error) return '同步异常';
  if (!codex.seen && !antigravity.seen) return '双向待触发';
  if (!codex.seen) return 'Codex 待触发';
  if (!antigravity.seen) return 'Antigravity 待触发';
  if (agents.every(a => pair.status[a].replied)) return '双方均已回传编号';
  return '两端已触发';
}

function describe(state: AppLinkStatus['status'][ChatAgent], agent: ChatAgent) {
  if (state.error) return state.error;
  if (!state.seen) return '尚未触发' + (state.pending ? ' · 首批 ' + state.pending + ' 条摘录待发送' : '') +
    (agent === 'codex' ? ' · 请在设置 → Hooks 审核后发送消息' : ' · 请彻底退出并重开 Antigravity 后发送消息');
  if (!state.injected) return '钩子已触发，暂无新增内容';
  const result = state.replied ? '模型已回复该编号' : state.recorded ? '已在原生记录中找到该批次' : '脚本已输出，接收待验证';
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
  const native = pair?.nativeSync;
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
      {!native && <p>在目标 App 的原对话里发消息时，钩子会传入另一端的近期进度。首次智能摘录，后续传入新增内容。两端侧栏可逐条查看合并记录。</p>}
      {agents.map(agent => {
        const options = overview.sessions.filter(s => !s.shared && s.agent === agent && workspace &&
          s.workspacePath === workspace && s.userMessageCount > 0 && !links.some(l => l[agent].id === s.nativeId));
        const state = pair?.status[agent];
        return <div key={agent} className="pair-end">
          <strong><span className={'dot ' + agent} />{pair && (agent === 'codex' ? 'Antigravity → ' : 'Codex → ')}{chatNames[agent]}</strong>
          {pair && state ? <>
            <div>{pair[agent].title} · {pair[agent].id.slice(-8)}</div>
            {native ? <small>已写入 {native.written[agent]} 轮 · 待写入 {native.pending[agent]} 轮
              {native.pending[agent] > 0 && ' · 等待目标 App 完全退出'}
              {state.error && ' · 钩子异常 ' + state.error}</small>
              : <small className={state.error || !state.seen ? 'handoff-error' : ''}>{describe(state, agent)}</small>}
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
        <p>保持 Hub 运行。仅同步开启后完成的文字问答。目标 App 运行时，钩子可静默传入待写入的近期内容。完全退出目标 App（⌘Q）后，Hub 会备份并追加到原会话。等显示已写入再重开。</p>
        {native ? <>
          {native.error && <p className="handoff-error" role="alert">{native.error}</p>}
          <p>{native.lastWrite && '最近写入 ' + new Date(native.lastWrite).toLocaleString() + '。'}关闭会取消排队，保留已写入内容，恢复原来的摘录通知。</p>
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
      {pair ? !native && <p>验证时在目标 App 问「这次同步的来源、批次编号和上一条需求是什么？」再核对编号。脚本输出仅代表钩子运行。断开会停止后续传入，已收到的历史会保留。</p>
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
