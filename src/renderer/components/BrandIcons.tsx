import React from 'react';
import type { AgentId } from '../../shared/ir';
import antigravityIconUrl from '../assets/antigravity-icon.png';
import codexIconUrl from '../assets/codex-icon.png';
import geminiIconUrl from '../assets/gemini-icon.png';
import hubIconUrl from '../assets/hub-icon.png';
import workbuddyIconUrl from '../assets/workbuddy-icon.png';

/** Session Hub brand mark generated via Nano Banana and masked for crisp Retina rendering. */
export function HubLogoIcon({ size = 18 }: { size?: number }) {
  return (
    <img
      src={hubIconUrl}
      width={size}
      height={size}
      alt=""
      aria-hidden="true"
      draggable={false}
      className="brand-img"
    />
  );
}

/** Official Google Antigravity brand mark extracted from Antigravity.app. */
export function AntigravityIcon({ size = 14 }: { size?: number }) {
  return (
    <img
      src={antigravityIconUrl}
      width={size}
      height={size}
      alt=""
      aria-hidden="true"
      draggable={false}
      className="brand-img"
    />
  );
}

/** Official OpenAI / Codex brand mark extracted from ChatGPT.app. */
export function CodexIcon({ size = 14 }: { size?: number }) {
  return (
    <img
      src={codexIconUrl}
      width={size}
      height={size}
      alt=""
      aria-hidden="true"
      draggable={false}
      className="brand-img"
    />
  );
}

/** Official WorkBuddy brand mark extracted from WorkBuddy.app. */
export function WorkBuddyIcon({ size = 14 }: { size?: number }) {
  return (
    <img
      src={workbuddyIconUrl}
      width={size}
      height={size}
      alt=""
      aria-hidden="true"
      draggable={false}
      className="brand-img"
    />
  );
}

/** Official Google 4-color Gemini sparkle extracted from Gemini.app. */
export function GeminiIcon({ size = 14 }: { size?: number }) {
  return (
    <img
      src={geminiIconUrl}
      width={size}
      height={size}
      alt=""
      aria-hidden="true"
      draggable={false}
      className="brand-img"
    />
  );
}

/** Anthropic warm-coral 12-ray starburst mark for Claude models. */
export function ClaudeIcon({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" className="brand-svg">
      <g stroke="#d97757" strokeWidth="1.9" strokeLinecap="round">
        <line x1="12" y1="2.5" x2="12" y2="9.2" />
        <line x1="12" y1="14.8" x2="12" y2="21.5" />
        <line x1="2.5" y1="12" x2="9.2" y2="12" />
        <line x1="14.8" y1="12" x2="21.5" y2="12" />
        <line x1="5.3" y1="5.3" x2="9.9" y2="9.9" />
        <line x1="14.1" y1="14.1" x2="18.7" y2="18.7" />
        <line x1="18.7" y1="5.3" x2="14.1" y2="9.9" />
        <line x1="9.9" y1="14.1" x2="5.3" y2="18.7" />
        <line x1="7.2" y1="3.4" x2="10.6" y2="9.4" />
        <line x1="13.4" y1="14.6" x2="16.8" y2="20.6" />
        <line x1="16.8" y1="3.4" x2="13.4" y2="9.4" />
        <line x1="10.6" y1="14.6" x2="7.2" y2="20.6" />
      </g>
      <circle cx="12" cy="12" r="2.2" fill="#d97757" />
    </svg>
  );
}

/** Subtle Orchestrator layered diamond mark. */
export function OrchestratorIcon({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" className="brand-svg">
      <path d="M12 3.5L20 8.5L12 13.5L4 8.5L12 3.5Z" stroke="#6366f1" strokeWidth="1.9" strokeLinejoin="round" />
      <path d="M4 13.2L12 18.2L20 13.2" stroke="#8b5cf6" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

/** Interlocking dual-ring icon representing a unified multi-agent session. */
export function UnifiedIcon({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" className="brand-svg">
      <circle cx="9.2" cy="12" r="5.2" stroke="#10b981" strokeWidth="2.1" />
      <circle cx="14.8" cy="12" r="5.2" stroke="#6366f1" strokeWidth="2.1" />
    </svg>
  );
}

export function AgentBrandIcon({ agent, size = 14 }: { agent: AgentId; size?: number }) {
  switch (agent) {
    case 'codex':
      return <CodexIcon size={size} />;
    case 'antigravity':
      return <AntigravityIcon size={size} />;
    case 'workbuddy':
      return <WorkBuddyIcon size={size} />;
    case 'gemini-cli':
      return <GeminiIcon size={size} />;
    case 'claude-code':
      return <ClaudeIcon size={size} />;
    case 'cursor':
      return <OrchestratorIcon size={size} />;
  }
}

export function ModelBrandIcon({ label, size = 14 }: { label: string; size?: number }) {
  const low = label.toLowerCase();
  if (low.includes('claude')) return <ClaudeIcon size={size} />;
  if (low.includes('orchestrator')) return <AntigravityIcon size={size} />;
  if (low.includes('gpt') || low.includes('codex')) return <CodexIcon size={size} />;
  if (
    low.includes('workbuddy') ||
    low.includes('deepseek') ||
    low.includes('minimax') ||
    low.includes('glm') ||
    low.includes('kimi') ||
    low.includes('qwen') ||
    low.includes('hy4') ||
    low.includes('hunyuan') ||
    low.includes('space-bunny') ||
    low.includes('mimo') ||
    /^step-\d/.test(low) ||
    /^(fast|balanced|deep)-model$/.test(low) ||
    low === '快速' || low === '均衡' || low === '极致'
  ) {
    return <WorkBuddyIcon size={size} />;
  }
  return <GeminiIcon size={size} />;
}
