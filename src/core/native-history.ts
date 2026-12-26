import type { AgentId, CanonicalSession } from '../shared/ir';
import { isCodexBoilerplate, redact } from './message-text';

export interface HistoryLine {
  role: 'user' | 'assistant';
  text: string;
  time?: number;
}
export type HistoryTurn = HistoryLine[];

const names: Record<AgentId, string> = {
  codex: 'Codex', antigravity: 'Antigravity', workbuddy: 'WorkBuddy', 'claude-code': 'Claude Code',
  'gemini-cli': 'Gemini CLI', cursor: 'Cursor',
};
const notice = /^(?:【Session Hub · 来自 |\[Session Hub (?:· |\/ app history\])|\[Hub GUI |::browser-complete\{|<(?:hook_context|send_user_message_question_reply|turn_aborted)>)/;

// Group within each source before merging so overlapping tasks cannot swap replies.
export function nativeHistory(sessions: Pick<CanonicalSession, 'agent' | 'messages'>[]) {
  let omitted = 0, images = 0;
  const streams = sessions.map(session => {
    const turns: HistoryTurn[] = [];
    let pending: HistoryTurn = [];
    function finish() {
      if (pending.at(-1)?.role === 'assistant') turns.push(pending);
      else omitted += pending.length;
      pending = [];
    }
    for (const m of session.messages) {
      if (m.role !== 'user' && m.role !== 'assistant') continue;
      images += m.images?.length ?? 0;
      let text = m.text.trim();
      if (notice.test(text) || isCodexBoilerplate(text) || m.phase === 'commentary' || m.toolCalls?.length) {
        omitted++;
        continue;
      }
      if (m.role === 'user') {
        if (pending.at(-1)?.role === 'assistant') finish();
        if (text.startsWith('# Files mentioned by the user:') && text.includes('## My request:')) {
          text = text.slice(text.indexOf('## My request:') + '## My request:'.length).replace(/<image name=[^>]+>/g, '').trim();
        }
        if (!text) { finish(); omitted++; continue; }
      } else {
        if (!pending.length || !text) { omitted++; continue; }
        if (!/^【来自 (Codex|Antigravity|Claude Code|Gemini CLI|Cursor)】/.test(text)) {
          text = '【来自 ' + names[m.authorAgent ?? session.agent] + '】\n' + text;
        }
      }
      const ms = Date.parse(m.timestamp ?? '');
      pending.push({ role: m.role, text: redact(text), time: Number.isFinite(ms) && ms > 0 ? ms : undefined });
    }
    finish();
    return turns;
  });
  // Merge shared history once when reuniting two branches. Require the same
  // timestamps, roles, provenance and text. Repeated turns within a stream stay.
  const turns: HistoryTurn[] = [];
  let overlap = 0;
  const offsets = streams.map(() => 0);
  for (;;) {
    let first = -1;
    streams.forEach((stream, i) => {
      const head = stream[offsets[i]];
      if (head && (first < 0 || (head[0].time ?? 0) < (streams[first][offsets[first]][0].time ?? 0))) first = i;
    });
    if (first < 0) break;
    const next = streams[first][offsets[first]++];
    const peer = 1 - first;
    const other = streams[peer]?.[offsets[peer]];
    if (other && next.every(m => m.time !== undefined) && JSON.stringify(next) === JSON.stringify(other)) {
      offsets[peer]++;
      overlap++;
    }
    turns.push(next);
  }
  return { turns, omitted, images, overlap };
}
