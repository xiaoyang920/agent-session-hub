import { randomUUID } from 'node:crypto';
import type { HistoryTurn } from './native-history';

export function codexId(now: number) {
  const suffix = randomUUID().replaceAll('-', '');
  const ms = now.toString(16).padStart(12, '0');
  return ms.slice(0, 8) + '-' + ms.slice(8) + '-7' + suffix.slice(13, 16) + '-' + suffix.slice(16, 20) + '-' + suffix.slice(20);
}

// Paginated desktop history requires both the UI events and the model records.
export function codexHistory(id: string, workspace: string, turns: HistoryTurn[], now: number,
    append?: { ordinal: number; ids: string[] }) {
  const rows: string[] = [];
  const add = (time: number, type: string, payload: object) => rows.push(JSON.stringify({
    ordinal: (append?.ordinal ?? 0) + rows.length, timestamp: new Date(time).toISOString(), type, payload,
  }));
  if (!append) add(now, 'session_meta', {
    id, session_id: id, timestamp: new Date(now).toISOString(), cwd: workspace,
    originator: 'agent-session-hub', source: 'cli', thread_source: 'user',
    history_mode: 'paginated', cli_version: '0.178.0-alpha.5', model_provider: 'openai',
  });
  for (const [index, turn] of turns.entries()) {
    const turn_id = append?.ids[index] ?? randomUUID();
    const first = turn[0].time ?? now;
    const last = Math.max(first, turn.at(-1)!.time ?? first);
    const started_at = Math.floor(first / 1000);
    const event = (time: number, type: string, data: object) => add(time, 'event_msg', { type, turn_id, ...data });
    event(first, 'task_started', { turn_attribution: { turn_id, turn_trigger: 'composer', root_turn_id: turn_id },
      root_turn_id: turn_id, started_at, collaboration_mode_kind: 'default' });
    for (const line of turn) {
      const time = line.time ?? first;
      const mid = randomUUID();
      const user = line.role === 'user';
      const msg = { type: 'message', id: mid, role: line.role,
        content: [{ type: user ? 'input_text' : 'output_text', text: line.text }],
        ...(!user && { phase: 'final_answer', status: 'completed' }) };
      const item = user ? { type: 'UserMessage', id: mid, content: [{ type: 'text', text: line.text, text_elements: [] }] } :
        { type: 'AgentMessage', id: mid, content: [{ type: 'Text', text: line.text }], phase: 'final_answer' };
      if (user) add(time, 'response_item', msg);
      event(time, 'item_completed', { thread_id: id, item, started_at_ms: time, completed_at_ms: time });
      if (!user) add(time, 'response_item', msg);
    }
    event(last, 'task_complete', { root_turn_id: turn_id, last_agent_message: turn.at(-1)!.text,
      started_at, completed_at: Math.floor(last / 1000), duration_ms: last - first });
  }
  return Buffer.from(rows.join('\n') + '\n');
}
