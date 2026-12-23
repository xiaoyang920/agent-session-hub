import React, { useMemo, useState } from 'react';
import { Check, ChevronDown, ChevronRight, Copy, FileText } from 'lucide-react';
import { runLabels, type CanonicalMessage } from '../../shared/ir';
import { MarkdownView } from './MarkdownView';

interface MessageItemProps {
  msg: CanonicalMessage;
  onLinkClick: (href?: string) => void;
}

export const MessageItem = React.memo(function MessageItem({ msg, onLinkClick }: MessageItemProps) {
  const [toolsOpen, setToolsOpen] = useState(false);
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

  const hasTools = Boolean(msg.toolCalls && msg.toolCalls.length > 0);
  const hasText = msg.text.trim().length > 0;

  return (
    <div className="turn-item assistant-turn">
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
      {hasTools && (
        <>
          <button className="tool-disclosure" onClick={() => setToolsOpen((v) => !v)}>
            {toolsOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            <span>{msg.toolCalls!.length} 项工具记录</span>
          </button>
          {toolsOpen && (
            <div className="tool-expanded-list">
              {msg.toolCalls!.map((tc, i) => (
                <div key={i} className="tool-entry">
                  <div className="tool-row" title={`${tc.name}: ${tc.summary}`}>
                    <span className="tool-row-kind">[{tc.kind}]</span>
                    {tc.name}: {tc.summary}
                  </div>
                  {tc.resultPreview && (
                    <div className="tool-row-result" title={tc.resultPreview}>
                      → {tc.resultPreview}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </>
      )}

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
