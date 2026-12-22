import React, { useEffect, useState } from 'react';
import { CopyPlus, RefreshCw, X } from 'lucide-react';
import type { CanonicalSession, ChatAgent } from '../../shared/ir';
import type { HubOverview, NativeCopyPreview } from '../../shared/types';
import { findPair } from './AppPairing';
import { chatNames } from './SharedComposer';

const clean = (err: unknown) => String(err).split('Error: ').at(-1);

export function NativeCopy({ session, overview, close }: {
  session: CanonicalSession; overview: HubOverview; close: () => void;
}) {
  const api = window.sessionHub;
  const pair = findPair(overview.appLinks, session);
  const originals = overview.sessions.filter(s => !s.shared && s.workspacePath === session.workspacePath);
  const paired = pair && ['codex:' + pair.codex.id, 'antigravity:' + pair.antigravity.id];
  const both = paired?.every(uid => originals.some(s => s.uid === uid)) ? paired : undefined;
  const [other, setOther] = useState(both ? (session.shared ? 'paired' : both.find(uid => uid !== session.uid) ?? '') : '');
  const [target, setTarget] = useState<ChatAgent>(session.agent === 'codex' && !session.shared ? 'antigravity' : 'codex');
  const [revision, setRevision] = useState(0);
  const [preview, setPreview] = useState<NativeCopyPreview>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [created, setCreated] = useState('');
  const uids = other === 'paired' && both ? both : [session.uid, ...(other ? [other] : [])];
  const id = created || preview?.existing;
  const request = { uids, target };
  const key = JSON.stringify(request);
  useEffect(() => {
    let current = true;
    setError(undefined);
    setCreated('');
    setPreview(undefined);
    api.previewNativeCopy(request).then(result => {
      if (current) setPreview(result);
    }).catch(e => { if (current) setError(clean(e)); });
    return () => { current = false; };
  }, [key, revision]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !busy) close(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [busy, close]);

  async function submit() {
    if (busy || !preview) return;
    setError(undefined);
    setBusy(true);
    try {
      if (id) await api.openNativeCopy(target, id);
      else setCreated(await api.createNativeCopy(request, preview.version));
    } catch (e) { setError(clean(e)); }
    finally { setBusy(false); }
  }

  return <div className="modal-backdrop" onClick={() => !busy && close()}>
    <section className="modal-card app-pair native-copy" role="dialog" aria-modal="true" aria-label="原生副本"
      onClick={e => e.stopPropagation()}>
      <header><h3><CopyPlus size={17}/>原生副本</h3>
        <button className="subtle-btn" aria-label="关闭" disabled={busy} onClick={close}><X size={14}/></button>
      </header>
      <p className="pair-path">{session.title} · {session.workspacePath}</p>
      {(!session.shared || both) && <label className="pair-end">导入内容
        <select value={other} disabled={busy} onChange={e => setOther(e.target.value)}>
          <option value="">{session.shared ? '当前统一会话的时间线' : '仅当前会话'}</option>
          {session.shared && both && <option value="paired">配对双方的原始记录（不含 Hub 单独产生的消息）</option>}
          {!session.shared && originals.filter(s => s.uid !== session.uid).map(s =>
            <option key={s.uid} value={s.uid}>合并 {s.agent} · {s.title.slice(0, 45)} · {s.nativeId.slice(-8)}</option>)}
        </select>
      </label>}
      <div className="seg-group">{(['codex', 'antigravity'] as const).map(agent =>
        <button key={agent} aria-pressed={agent === target} className={'seg-btn' + (agent === target ? ' active' : '')}
          onClick={() => setTarget(agent)} disabled={busy}>导入 {chatNames[agent]}</button>)}</div>
      {preview ? <>
        <div className="copy-sample">
          <strong>{preview.turns} 轮 · {preview.count} 条消息 · {preview.chars.toLocaleString()} 字</strong>
          {preview.added !== undefined && preview.added > 0 && <span> · 较上次新增 {preview.added} 轮</span>}
          {preview.overlap > 0 && <span> · 已合并 {preview.overlap} 轮相同记录</span>}
          <p>最近两轮节选</p>
          {preview.sample.map((line, i) => <div key={i} className={line.role}>{line.text}</div>)}
        </div>
        <p>只导入已回答的文字对话，回复标明来源。已跳过 {preview.omitted} 条消息和 {preview.images} 张图片。工具输出、系统消息和内部推理不导入。</p>
        {id ? <div role="status" className="copy-success">{created ? '已创建本地副本' : '内容未变，复用已有副本'} · {id.slice(-8)}
          {target === 'antigravity' && <div>打开 App 后，在项目侧栏选择以首条提问命名的会话。</div>}</div> :
          <p>会在本机新建独立会话，保留旧版本和原记录。副本不会自动更新。导入不发送消息，续聊时历史可能提交给目标服务。</p>}
        {target === 'antigravity' && !id && <p>实验功能 · 需完全退出 Antigravity。Hub 会备份本地会话索引，再添加新会话。请等写入完成后再打开 App。</p>}
        {preview.blocked && <div className="chat-warning">{preview.blocked}</div>}
      </> : !error && <p>正在整理问答…</p>}
      {error && <div className="handoff-error" role="alert">{error}</div>}
      <footer><button className="subtle-btn" disabled={busy} onClick={() => setRevision(r => r + 1)}>
        <RefreshCw size={13}/>刷新预览</button>
        <button className="send-circle-btn" disabled={busy || !preview || !!preview.blocked} onClick={() => void submit()}>
          {busy ? '处理中…' : id ? '打开 ' + chatNames[target] : '创建本地副本'}</button>
      </footer>
    </section>
  </div>;
}
