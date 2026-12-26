import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { AgentId, CanonicalMessage } from '../../shared/ir';
import { AgentBrandIcon } from './BrandIcons';

export interface MinimapTurn {
  index: number;
  userMsgId: string;
  rawMessageIndex: number;
  question: string;
  replyPreview: string;
  agent?: AgentId;
  hasImages: boolean;
}

function cleanQuestion(raw: string): string {
  let text = raw
    .replace(/\n*\[Hub 图片附件\]\n(?:- .+\n?)*/g, '')
    .replace(/<image\b[^>]*>(?:\s*<\/image>)?/gi, '')
    .trim();
  if (text.startsWith('# Files mentioned by the user:')) {
    const idx = text.indexOf('## My request:');
    text = idx >= 0 ? text.slice(idx + '## My request:'.length).trim() : '';
  }
  text = text
    .replace(/<image\b[^>]*>(?:\s*<\/image>)?/gi, '')
    .replace(/@\[[^\]]+\]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return text || '（图片消息）';
}

function cleanReply(raw: string): string {
  return raw
    .replace(/```[\s\S]*?```/g, ' [代码] ')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[#>*_`~]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 140);
}

export function buildMinimapTurns(messages: CanonicalMessage[], shared: boolean, fallbackAgent: AgentId): MinimapTurn[] {
  const turns: MinimapTurn[] = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m.role !== 'user') continue;
    if (shared && /^(?:【Session Hub · 来自 |::browser-complete\{)/.test(m.text)) continue;
    const hasImages = Boolean(m.images?.length) || m.text.includes('[Hub 图片附件]');
    let replyPreview = '';
    let replyAgent: AgentId | undefined = m.authorAgent;
    for (let j = i + 1; j < messages.length; j++) {
      const next = messages[j];
      if (next.role === 'user' && !(shared && /^(?:【Session Hub · 来自 |::browser-complete\{)/.test(next.text))) {
        break;
      }
      if (next.role === 'assistant' && next.text.trim()) {
        replyAgent = next.authorAgent ?? fallbackAgent;
        const cleaned = cleanReply(next.text);
        if (cleaned) replyPreview = cleaned;
        if (next.phase === 'final_answer' || (!next.toolCalls?.length && next.phase !== 'commentary')) {
          break;
        }
      }
    }
    turns.push({
      index: turns.length,
      userMsgId: m.id,
      rawMessageIndex: i,
      question: cleanQuestion(m.text).slice(0, 90),
      replyPreview: replyPreview || '正在处理或仅执行工具…',
      agent: replyAgent ?? fallbackAgent,
      hasImages,
    });
  }
  return turns;
}

interface TurnMinimapProps {
  messages: CanonicalMessage[];
  shared: boolean;
  fallbackAgent: AgentId;
  scrollRef: React.RefObject<HTMLDivElement | null>;
  onJump: (turn: MinimapTurn) => void;
}

export const TurnMinimap = React.memo(function TurnMinimap({
  messages,
  shared,
  fallbackAgent,
  scrollRef,
  onJump,
}: TurnMinimapProps) {
  const turns = useMemo(
    () => buildMinimapTurns(messages, shared, fallbackAgent),
    [messages, shared, fallbackAgent]
  );

  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);
  const [hoverY, setHoverY] = useState(0);
  const [activeId, setActiveId] = useState<string | null>(null);
  const railRef = useRef<HTMLDivElement | null>(null);
  const leaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Track active turn passively on scroll without triggering App re-renders
  useEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller || turns.length < 2) return;
    let raf = 0;
    const syncActive = () => {
      raf = 0;
      const nodes = scroller.querySelectorAll<HTMLElement>('[data-user-turn-id]');
      if (!nodes.length) return;
      const pivot = scroller.scrollTop + scroller.clientHeight * 0.36;
      let chosen = nodes[0].dataset.userTurnId ?? null;
      for (let i = 0; i < nodes.length; i++) {
        if (nodes[i].offsetTop <= pivot) chosen = nodes[i].dataset.userTurnId ?? chosen;
        else break;
      }
      setActiveId(prev => (prev === chosen ? prev : chosen));
    };
    const onScroll = () => {
      if (!raf) raf = requestAnimationFrame(syncActive);
    };
    syncActive();
    scroller.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      scroller.removeEventListener('scroll', onScroll);
      if (raf) cancelAnimationFrame(raf);
    };
  }, [scrollRef, turns.length]);

  useEffect(() => () => {
    if (leaveTimer.current) clearTimeout(leaveTimer.current);
  }, []);

  if (turns.length < 2) return null;

  const cancelLeave = () => {
    if (leaveTimer.current) {
      clearTimeout(leaveTimer.current);
      leaveTimer.current = null;
    }
  };

  const scheduleLeave = () => {
    cancelLeave();
    leaveTimer.current = setTimeout(() => setHoveredIdx(null), 110);
  };

  const handleTickEnter = (idx: number, el: HTMLButtonElement) => {
    cancelLeave();
    setHoveredIdx(idx);
    const rail = railRef.current;
    if (rail) {
      const railRect = rail.getBoundingClientRect();
      const tickRect = el.getBoundingClientRect();
      const relY = tickRect.top - railRect.top + tickRect.height / 2;
      const maxTop = Math.max(48, railRect.height - 62);
      setHoverY(Math.max(48, Math.min(maxTop, relY)));
    }
  };

  const hovered = hoveredIdx !== null ? turns[hoveredIdx] : null;
  const compact = turns.length > 42;

  return (
    <div
      className="turn-minimap"
      ref={railRef}
      onMouseLeave={scheduleLeave}
      aria-label="对话轮次导航"
    >
      <div className={`turn-minimap-rail ${compact ? 'compact' : ''}`}>
        {turns.map((turn, idx) => {
          const isActive = activeId === turn.userMsgId;
          const dist = hoveredIdx === null ? 99 : Math.abs(idx - hoveredIdx);
          const width =
            dist === 0 ? 22
            : dist === 1 ? 15
            : dist === 2 ? 11
            : dist === 3 ? 8
            : isActive ? 13
            : 6;
          return (
            <button
              key={turn.userMsgId}
              type="button"
              className={`turn-tick-btn ${dist === 0 ? 'hovered' : ''} ${isActive ? 'active' : ''}`}
              aria-label={`第 ${idx + 1} 轮：${turn.question}`}
              onMouseEnter={(e) => handleTickEnter(idx, e.currentTarget)}
              onFocus={(e) => handleTickEnter(idx, e.currentTarget)}
              onClick={() => {
                setHoveredIdx(null);
                onJump(turn);
              }}
            >
              <span className="turn-tick-bar" style={{ width }} />
            </button>
          );
        })}
      </div>

      {hovered && (
        <div
          role="button"
          tabIndex={0}
          className="turn-minimap-card"
          style={{ top: hoverY }}
          onMouseEnter={cancelLeave}
          onMouseLeave={scheduleLeave}
          onClick={() => {
            setHoveredIdx(null);
            onJump(hovered);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              setHoveredIdx(null);
              onJump(hovered);
            }
          }}
        >
          <div className="turn-minimap-card-head">
            <strong className="turn-minimap-q">{hovered.question}</strong>
            <span className="turn-minimap-meta">
              {hovered.agent && <AgentBrandIcon agent={hovered.agent} size={12} />}
              <span>#{hovered.index + 1}</span>
            </span>
          </div>
          <p className="turn-minimap-a">{hovered.replyPreview}</p>
        </div>
      )}
    </div>
  );
});
