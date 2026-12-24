import React, { useMemo, useState } from 'react';
import { BookOpen, LoaderCircle, SquareTerminal, Check, ChevronRight, Circle, CircleCheck, CircleDashed, CircleHelp, Copy, FileText } from 'lucide-react';
import { runLabels, type AgentId, type CanonicalMessage, type CanonicalToolCall } from '../../shared/ir';
import type { NativeLive } from '../../shared/types';
import { actions, activityTitle, staleProgressMs, focusText, readPlan, type DisplayTurn, type PlanStep } from '../chat-display';
import { MarkdownView } from './MarkdownView';

interface MessageItemProps {
  msg: CanonicalMessage;
  progress: boolean;
  onLinkClick: (href?: string) => void;
}

const MessageItem = React.memo(function MessageItem({ msg, progress, onLinkClick }: MessageItemProps) {
  const [copied, setCopied] = useState(false);

  const parsedUser = useMemo(() => (msg.role === 'user' ? parseUserDisplay(msg.text) : null), [msg.role, msg.text]);

  const handleCopy = async () => {
    await window.sessionHub.copyText(msg.text);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  if (msg.role === 'user' && parsedUser) {
    return (
      <div className="turn-item user-turn">
        {msg.images && msg.images.length > 0 && (
          <div className="user-thumbs">
            {msg.images.map((src, i) => (
              <img key={i} src={src} alt="attachment" className="user-thumb" loading="lazy" />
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

function parseUserDisplay(raw: string): { attachments: string[]; body: string } {
  const attachments: string[] = [];
  let text = raw.trim();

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
  text = text.replace(atFileRegex, '').trim();

  return { attachments, body: text };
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

const statusLabels = { done: '已完成', in_progress: '进行中', pending: '待处理', unknown: '状态未知' };
const statusIcons = { done: CircleCheck, in_progress: CircleDashed, pending: Circle, unknown: CircleHelp };

function Plan({ steps }: { steps: PlanStep[] }) {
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
}

function ToolDetail({ tool }: { tool: CanonicalToolCall }) {
  const plan = readPlan(tool);
  const detail = focusText(tool) || (plan?.length ? plan.map(s => statusLabels[s.status] + ' · ' + s.title).join('\n') : tool.summary);
  return (
    <li className="tool-entry">
      <strong>{tool.name}</strong>
      {tool.execution && <span className={'tool-state ' + tool.execution}>
        {{ pending: '暂无结果', completed: '已返回', failed: '执行异常' }[tool.execution]}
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

function Activity({ tools, focus }: { tools: CanonicalToolCall[]; focus?: string }) {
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
}

interface ChatTurnProps {
  turn: DisplayTurn;
  agent: AgentId;
  author?: string;
  onLinkClick: MessageItemProps['onLinkClick'];
}

export function ChatTurn({ turn: { first, blocks, model }, agent, author, onLinkClick }: ChatTurnProps) {
  if (!blocks.length) return null;
  if (first.role === 'user') return <MessageItem msg={first} progress={false} onLinkClick={onLinkClick} />;
  return (
    <div className="turn-item assistant-turn-group">
      {author && first.role === 'assistant' && (
        <div className="agent-author">
          <span className={'dot ' + agent} />
          <span>{author}</span>
          {model && !first.mirrored && <small className="reply-model" title="原生会话记录的模型">{model}</small>}
        </div>
      )}
      {blocks.map((block, i) => block.type === 'message'
        ? <MessageItem key={block.key} msg={block.message} progress={block.progress} onLinkClick={onLinkClick} />
        : <React.Fragment key={block.key}>
            {!!block.plan?.length && <Plan steps={block.plan} />}
            <Activity tools={block.tools} focus={i === blocks.length - 1 ? block.focus : undefined} />
          </React.Fragment>
      )}
    </div>
  );
}

export function LiveProgress({ item, name }: { item: NativeLive; name: string }) {
  const [now, setNow] = useState(Date.now);
  React.useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const elapsed = Math.max(0, Math.floor((now - item.started) / 1000));
  const stale = now - item.updated >= staleProgressMs;
  return <div className="turn-item native-live">
    {stale ? <CircleDashed size={15} /> : <LoaderCircle className="spin" size={15} />}
    <span role="status">{name} · {stale ? '等待新进度，请查看原生 App' : <>
      {item.tools ? '正在执行' : '处理中'}{item.action && ' · ' + item.action}
      {!!item.pending && ' · ' + item.pending + ' 项待返回'}
    </>}</span>
    <time dateTime={'PT' + elapsed + 'S'}>{elapsed >= 60 && Math.floor(elapsed / 60) + ' 分 '}{elapsed % 60} 秒</time>
  </div>;
}
