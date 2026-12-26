import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ArrowDown, ArrowLeftRight, Check, Copy, Search } from 'lucide-react';
import type { HistoryPanelData, PanelMessage } from '../shared/types';
import { MarkdownView } from './components/MarkdownView';
import './styles.css';
import './mirror.css';

const names = { codex: 'Codex', antigravity: 'Antigravity', workbuddy: 'WorkBuddy' };
const page = 36;
const inert = () => {};
const formatter = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });

const Row = React.memo(function Row({ row }: { row: PanelMessage }) {
  const [copied, setCopied] = useState(false);
  const time = Date.parse(row.timestamp ?? '');
  return <article className={row.role} data-agent={row.agent}>
    <div className="byline">
      <i />{row.role === 'user' && '我 · '}{names[row.agent]}{row.progress && ' · 进度'}
      {Number.isFinite(time) && <time title={new Date(time).toLocaleString()}>{formatter.format(time)}</time>}
      {row.text && <button title="复制正文" aria-label="复制正文" onClick={async () => {
        await navigator.clipboard.writeText(row.text);
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      }}>{copied ? <Check size={13} /> : <Copy size={13} />}</button>}
    </div>
    {row.images?.map((src, i) => <details key={i}><summary>图片 {i + 1}</summary><img src={src} loading="lazy" /></details>)}
    {row.text && (row.role === 'user' ? <div className="bubble">{row.text}</div> :
      <MarkdownView content={row.text} onLinkClick={inert} />)}
  </article>;
});

function Mirror() {
  const [data, setData] = useState<HistoryPanelData>();
  const [notice, setNotice] = useState('正在读取配对记录…');
  const [query, setQuery] = useState('');
  const [agent, setAgent] = useState('all');
  const [limit, setLimit] = useState(page);
  const [away, setAway] = useState(false);
  const [unread, setUnread] = useState(0);
  const scroll = useRef<HTMLDivElement>(null);
  const atEnd = useRef(true);
  const before = useRef(0);
  const last = useRef('');
  const key = location.hash.slice(1);
  useEffect(() => {
    const reload = () => location.reload();
    window.addEventListener('hashchange', reload);
    return () => window.removeEventListener('hashchange', reload);
  }, []);
  useEffect(() => {
    if (!key) { setNotice('请使用 Hub 配对窗口提供的完整面板地址'); return; }
    let timer: ReturnType<typeof setTimeout>, etag = '', stopped = false;
    async function update() {
      try {
        const result = await fetch('/history', { cache: 'no-store', headers: { 'X-Session-Link': key,
          ...(etag ? { 'If-None-Match': etag } : {}) } });
        if (stopped) return;
        if (result.status === 410 || result.status === 403) {
          setData(undefined);
          setNotice('此配对已断开或地址无效');
          return;
        }
        if (result.status !== 304) {
          if (!result.ok) throw Error();
          const next: HistoryPanelData = await result.json();
          if (stopped) return;
          etag = result.headers.get('etag') ?? '';
          document.title = next.project + ' · 双端记录';
          setData(next);
        }
        setNotice('');
      } catch { setData(undefined); etag = ''; setNotice('暂时无法更新，请确认 Hub 正在运行且两端记录可读'); }
      if (!stopped) timer = setTimeout(update, 2500);
    }
    void update();
    return () => { stopped = true; clearTimeout(timer); };
  }, [key]);

  const rows = useMemo(() => {
    const q = query.trim().toLowerCase();
    return data?.rows.filter(m => (agent === 'all' || agent === m.agent) &&
      (!q || m.text.toLowerCase().includes(q))) ?? [];
  }, [data, query, agent]);
  function bottom() {
    const el = scroll.current;
    if (el) el.scrollTop = el.scrollHeight;
    atEnd.current = true;
    setAway(false);
    setUnread(0);
  }
  useLayoutEffect(() => {
    if (!atEnd.current && last.current && rows.at(-1)?.id !== last.current) {
      const delta = rows.length - rows.findIndex(r => r.id === last.current) - 1;
      if (delta > 0 && delta < rows.length) {
        setLimit(n => n + delta);
        setUnread(n => n + delta);
      }
    }
    const el = scroll.current;
    if (!el) return;
    if (before.current) {
      el.scrollTop = el.scrollHeight - before.current;
      before.current = 0;
    } else if (atEnd.current) bottom();
    last.current = rows.at(-1)?.id ?? '';
  }, [rows, limit]);
  const reset = () => { atEnd.current = true; setLimit(page); setUnread(0); };
  return <main className="mirror">
    <header>
      <div className="mirror-title"><ArrowLeftRight size={16} />双端记录 <span>{data?.project}</span>
        {!notice && <small><i />已连接</small>}</div>
      <div className="finder"><Search size={14} /><input type="search" value={query} placeholder="搜索全部对话"
        onChange={e => { reset(); setQuery(e.target.value); }} /></div>
      <nav>{(['all', 'codex', 'antigravity', ...(data?.rows.some(r => r.agent === 'workbuddy') ? (['workbuddy'] as const) : [])] as const).map(a => <button key={a} aria-pressed={a === agent}
        onClick={() => { reset(); setAgent(a); }}>{a === 'all' ? '全部' : names[a]}</button>)}
        <span>{rows.length} 条</span></nav>
    </header>
    {notice && <aside role="status">{notice}</aside>}
    <div className="stream" ref={scroll} onScroll={e => {
      const el = e.currentTarget;
      atEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
      setAway(!atEnd.current);
      if (atEnd.current) setUnread(0);
    }}>
      {rows.length > limit && <button className="older" onClick={() => {
        const el = scroll.current!;
        before.current = el.scrollHeight - el.scrollTop;
        setLimit(n => n + page);
      }}>查看更早消息 · 还有 {rows.length - limit} 条</button>}
      {!notice && !rows.length && <aside>没有匹配的消息</aside>}
      {rows.slice(-limit).map(m => <Row key={m.id} row={m} />)}
    </div>
    {away && <button className="latest" onClick={bottom}><ArrowDown size={14} />{unread ? unread + ' 条新消息' : '回到最新'}</button>}
  </main>;
}

createRoot(document.getElementById('root')!).render(<Mirror />);
