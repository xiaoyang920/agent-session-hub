import React, { useEffect, useMemo, useState } from 'react';
import { BookOpen, CircleAlert, ExternalLink, LoaderCircle, SquareTerminal, Check, ChevronRight, Circle, CircleCheck, CircleDashed, CircleHelp, CircleMinus, CircleX, Copy, FileText } from 'lucide-react';
import { runLabels, type AgentId, type CanonicalMessage, type CanonicalToolCall } from '../../shared/ir';
import type { NativeLive } from '../../shared/types';
import { liveExpired, liveState } from '../../shared/live-progress';
import { actions, activityTitle, focusText, readPlan, type DisplayTurn, type PlanStep } from '../chat-display';
import { MarkdownView } from './MarkdownView';
import { AgentBrandIcon } from './BrandIcons';

// In-memory LRU cache for local attachment data URLs so scrolling never re-reads disk
const imageCache = new Map<string, string>();
function cacheImage(key: string, dataUrl: string) {
  if (imageCache.size > 60) {
    const first = imageCache.keys().next().value;
    if (first) imageCache.delete(first);
  }
  imageCache.set(key, dataUrl);
}

const LocalAttachmentThumb = React.memo(function LocalAttachmentThumb({
  filePath,
  onImageClick,
}: {
  filePath: string;
  onImageClick?: (src: string) => void;
}) {
  const [src, setSrc] = useState<string | null>(() => imageCache.get(filePath) ?? null);

  useEffect(() => {
    if (src) return;
    let alive = true;
    void window.sessionHub?.readImage(filePath).then(url => {
      if (!alive || !url) return;
      cacheImage(filePath, url);
      setSrc(url);
    }).catch(() => {});
    return () => { alive = false; };
  }, [filePath, src]);

  if (!src) {
    const name = filePath.split(/[/\\]/).pop() || '图片';
    return (
      <span className="file-chip">
        <FileText size={12} />
        {name}
      </span>
    );
  }

  return (
    <button
      type="button"
      className="user-thumb-btn"
      onClick={() => onImageClick?.(src)}
      title="点击查看大图"
    >
      <img src={src} alt="attachment" className="user-thumb" loading="lazy" decoding="async" />
    </button>
  );
});

interface MessageItemProps {
  msg: CanonicalMessage;
  progress: boolean;
  onLinkClick: (href?: string) => void;
  onImageClick?: (src: string) => void;
}

const MessageItem = React.memo(function MessageItem({ msg, progress, onLinkClick, onImageClick }: MessageItemProps) {
  const [copied, setCopied] = useState(false);

  const parsedUser = useMemo(() => (msg.role === 'user' ? parseUserDisplay(msg.text) : null), [msg.role, msg.text]);

  const handleCopy = async () => {
    await window.sessionHub.copyText(msg.text);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  if (msg.role === 'user' && parsedUser) {
    const hasInlineImgs = Boolean(msg.images?.length) || parsedUser.imagePaths.length > 0;
    return (
      <div className="turn-item user-turn" data-user-turn-id={msg.id}>
        {hasInlineImgs && (
          <div className="user-thumbs">
            {msg.images?.map((src, i) => (
              <button
                key={'inline-' + i}
                type="button"
                className="user-thumb-btn"
                onClick={() => onImageClick?.(src)}
                title="点击查看大图"
              >
                <img src={src} alt="attachment" className="user-thumb" loading="lazy" decoding="async" />
              </button>
            ))}
            {parsedUser.imagePaths.map((p, i) => (
              <LocalAttachmentThumb key={'file-' + i + p} filePath={p} onImageClick={onImageClick} />
            ))}
          </div>
        )}
        {parsedUser.attachments.length > 0 && (
          <div className="user-attachments">
            {parsedUser.attachments.map((name, i) => (
              <span key={i} className="file-chip">
                <FileText size={12} />
                {name}
              </span>
            ))}
          </div>
        )}
        {parsedUser.body && <div className="user-bubble">{parsedUser.body}</div>}
      </div>
    );
  }

  const hasText = msg.text.trim().length > 0;

  return (
    <div className={progress ? 'assistant-turn progress-note' : 'assistant-turn'}>
      {msg.run && <div className={'run-record ' + msg.run.status}>
        <div>
          <span>{runLabels[msg.run.status]}</span>
          {msg.run.trace && <button className="msg-copy-btn" onClick={() => onLinkClick(msg.run!.trace!)}>
            <FileText size={12} />查看执行记录
          </button>}
        </div>
        {msg.run.error && <div className="run-error">{msg.run.error}</div>}
        {msg.run.lastTest && <div>{msg.run.lastTest}</div>}
      </div>}
      {hasText && <MarkdownView content={msg.text} onLinkClick={onLinkClick} />}

      {hasText && (
        <div className="assistant-footer">
          <button className="msg-copy-btn" onClick={() => void handleCopy()} title="复制这条回复">
            {copied ? <Check size={12} /> : <Copy size={12} />}
            <span>{copied ? '已复制' : '复制'}</span>
          </button>
          {msg.timestamp && <span>{formatShortTime(msg.timestamp)}</span>}
        </div>
      )}
    </div>
  );
});

export function parseUserDisplay(raw: string): { attachments: string[]; imagePaths: string[]; body: string } {
  const attachments: string[] = [];
  const imagePaths: string[] = [];
  let text = raw.trim();

  // Extract Hub image attachment block cleanly without breaking raw transcript text
  const imgBlockRe = /\n*\[Hub 图片附件\]\n((?:- [^\n]+\n?)+)/;
  const imgMatch = imgBlockRe.exec(text);
  if (imgMatch) {
    for (const line of imgMatch[1].split('\n')) {
      const p = line.replace(/^- /, '').trim();
      if (p) imagePaths.push(p);
    }
    text = text.replace(imgBlockRe, '').trim();
  }

  if (text.startsWith('# Files mentioned by the user:')) {
    const reqIdx = text.indexOf('## My request:');
    const headerPart = reqIdx >= 0 ? text.slice(0, reqIdx) : text;
    const matches = headerPart.matchAll(/^##\s+(.+?):?\s*$/gm);
    for (const m of matches) {
      const name = m[1].trim();
      if (name && name !== 'My request') {
        attachments.push(name);
      }
    }
    text = reqIdx >= 0 ? text.slice(reqIdx + '## My request:'.length).trim() : '';
  }

  const atFileRegex = /@\[([^\]]+)\]/g;
  let match: RegExpExecArray | null;
  while ((match = atFileRegex.exec(text)) !== null) {
    const parts = match[1].split(/[/\\]/).filter(Boolean);
    attachments.push(parts[parts.length - 1] || match[1]);
  }
  text = text
    .replace(atFileRegex, '')
    .replace(/<image\b[^>]*>(?:\s*<\/image>)?/gi, '')
    .trim();

  return { attachments, imagePaths, body: text };
}

function formatShortTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) {
    return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
  }
  return `${d.getMonth() + 1}/${d.getDate()} ${d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })}`;
}

const statusLabels = { done: '已完成', in_progress: '进行中', pending: '待处理', failed: '未完成', skipped: '已跳过', unknown: '状态未知' };
const statusIcons = { done: CircleCheck, in_progress: CircleDashed, pending: Circle, failed: CircleX, skipped: CircleMinus, unknown: CircleHelp };

const Plan = React.memo(function Plan({ steps }: { steps: PlanStep[] }) {
  return (
    <ol className="agent-plan" aria-label="任务清单">
      {steps.map(({ title, status }, i) => {
        const Icon = statusIcons[status];
        return <li key={i} className={status}>
          <Icon size={15} aria-label={statusLabels[status]} role="img" />
          <span>{title}</span>
        </li>;
      })}
    </ol>
  );
});

function ToolDetail({ tool }: { tool: CanonicalToolCall }) {
  const plan = readPlan(tool);
  const detail = focusText(tool) || (plan?.length ? plan.map(s => statusLabels[s.status] + ' · ' + s.title).join('\n') : tool.summary);
  return (
    <li className="tool-entry">
      <strong>{tool.name}</strong>
      {tool.execution && <span className={'tool-state ' + tool.execution}>
        {{ pending: '暂无结果', running: '已启动', completed: '已返回', failed: '执行异常' }[tool.execution]}
      </span>}
      {detail && detail !== tool.name && <span>{detail}</span>}
      {tool.actions?.map((action, i) => <div key={i}>
        {actions[action.kind]} · {action.summary}
        {action.exitCode !== undefined ? ' · 退出码 ' + action.exitCode : action.failed ? ' · 失败' : ''}
      </div>)}
      {tool.resultPreview && <pre>{tool.resultPreview}</pre>}
    </li>
  );
}

const Activity = React.memo(function Activity({ tools, focus }: { tools: CanonicalToolCall[]; focus?: string }) {
  const [open, setOpen] = useState(false);
  const title = activityTitle(tools);
  const Icon = tools.some(t => ['file_read', 'search'].includes(t.kind) ||
    t.actions?.some(a => ['file_read', 'search'].includes(a.kind))) ? BookOpen : SquareTerminal;
  return (
    <div className="tool-block">
      <button className="tool-disclosure" aria-expanded={open} onClick={() => setOpen(v => !v)}
        title={title + ' · ' + tools.length + ' 项记录'}>
        <Icon size={14} aria-hidden="true" />
        <span>{focus || title}</span>
        <ChevronRight size={14} aria-hidden="true" />
      </button>
      {open && <ol className="tool-expanded-list">
        {tools.map((tool, i) => <ToolDetail key={i} tool={tool} />)}
      </ol>}
    </div>
  );
});

interface ChatTurnProps {
  turn: DisplayTurn;
  agent: AgentId;
  author?: string;
  onLinkClick: MessageItemProps['onLinkClick'];
  onImageClick?: (src: string) => void;
}

function sameBlocks(a: DisplayTurn['blocks'], b: DisplayTurn['blocks']): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i], y = b[i];
    if (x.type !== y.type || x.key !== y.key) return false;
    if (x.type === 'message' && y.type === 'message') {
      if (x.progress !== y.progress || x.message !== y.message) return false;
    } else if (x.type === 'activity' && y.type === 'activity') {
      if (x.focus !== y.focus || x.tools.length !== y.tools.length) return false;
      for (let j = 0; j < x.tools.length; j++) {
        if (x.tools[j] !== y.tools[j]) return false;
      }
      if ((x.plan?.length ?? 0) !== (y.plan?.length ?? 0)) return false;
      if (x.plan && y.plan) {
        for (let j = 0; j < x.plan.length; j++) {
          if (x.plan[j].title !== y.plan[j].title || x.plan[j].status !== y.plan[j].status) return false;
        }
      }
    }
  }
  return true;
}

export const ChatTurn = React.memo(function ChatTurn({
  turn: { first, blocks, model },
  agent,
  author,
  onLinkClick,
  onImageClick,
}: ChatTurnProps) {
  if (!blocks.length) return null;
  if (first.role === 'user') {
    return <MessageItem msg={first} progress={false} onLinkClick={onLinkClick} onImageClick={onImageClick} />;
  }
  return (
    <div className="turn-item assistant-turn-group">
      {author && first.role === 'assistant' && (
        <div className="agent-author">
          <AgentBrandIcon agent={agent} size={13} />
          <span>{author}</span>
          {model && !first.mirrored && <small className="reply-model" title="原生会话记录的模型">{model}</small>}
        </div>
      )}
      {blocks.map((block, i) => block.type === 'message'
        ? <MessageItem key={block.key} msg={block.message} progress={block.progress} onLinkClick={onLinkClick} onImageClick={onImageClick} />
        : <React.Fragment key={block.key}>
            {!!block.plan?.length && <Plan steps={block.plan} />}
            <Activity tools={block.tools} focus={i === blocks.length - 1 ? block.focus : undefined} />
          </React.Fragment>
      )}
    </div>
  );
}, (prev, next) =>
  prev.agent === next.agent &&
  prev.author === next.author &&
  prev.onLinkClick === next.onLinkClick &&
  prev.onImageClick === next.onImageClick &&
  prev.turn.first === next.turn.first &&
  prev.turn.model === next.turn.model &&
  sameBlocks(prev.turn.blocks, next.turn.blocks)
);

function duration(seconds: number) {
  return (seconds >= 60 ? Math.floor(seconds / 60) + ' 分 ' : '') + seconds % 60 + ' 秒';
}

export function LiveProgress({ item, name, onOpen, onResize }: {
  item: NativeLive; name: string; onOpen: () => Promise<void>; onResize: () => void;
}) {
  const [now, setNow] = useState(Date.now);
  const [openError, setOpenError] = useState(false);
  const expired = liveExpired(item, Math.max(now, item.updated));
  useEffect(() => {
    if (expired) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [expired]);
  const { label, attention, detail } = liveState(item, now);
  const card = attention || !!detail;
  React.useLayoutEffect(() => {
    if (card && !expired) onResize();
  }, [card, expired, onResize, detail?.since, openError]);
  if (expired) return null;

  const elapsed = Math.max(0, Math.floor((now - (detail?.since ?? item.started)) / 1000));
  const time = <time dateTime={'PT' + elapsed + 'S'}>{detail && '已等待 '}{duration(elapsed)}</time>;
  const icon = attention ? <CircleAlert size={16} /> : <LoaderCircle className="spin" size={15} />;
  if (!card) return <div className="turn-item native-live">
    {icon}
    <span role="status">{name} · {label}{item.action && ' · ' + item.action}
      {!!item.pending && ' · ' + item.pending + ' 项待返回'}
    </span>
    {time}
  </div>;

  return <section className={'turn-item wait-card' + (attention ? ' needs-attention' : '')}>
    <div className="wait-head">
      {icon}
      <strong role="status">{name} · {label}</strong>
      {time}
      <button type="button" className="subtle-btn" onClick={async () => {
        setOpenError(false);
        try { await onOpen(); } catch { setOpenError(true); }
      }}>打开 {name} <ExternalLink size={13} /></button>
    </div>
    {(detail?.title || item.action) && <div className="wait-title">{detail?.title || item.action}</div>}
    {detail?.command && <code dir="auto">{detail.command}</code>}
    {!!detail?.options?.length && <ol className="wait-options" aria-label="原生提问选项">
      {detail.options.map((option, i) => <li key={i}>{option}</li>)}
    </ol>}
    <div className="wait-hint">{detail?.kind === 'question'
      ? '请在原生会话中回答，后续进度会自动同步。'
      : detail?.kind === 'permission' ? '命令请求在沙盒外运行。请到原生会话查看是否有授权提示。'
      : attention ? '暂时没有新记录。请到原生会话查看任务进度。'
      : '命令尚未返回，进度会自动更新。'}
      {item.pending > 1 && ' 另有 ' + (item.pending - 1) + ' 项待返回。'}
    </div>
    {openError && <div role="alert">未能打开 {name}，请手动切换到原生会话。</div>}
  </section>;
}
