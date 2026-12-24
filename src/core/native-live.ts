import type { CanonicalMessage, CanonicalSession, CanonicalToolCall, NativeAction } from '../shared/ir';
import type { AppDelivery, NativeLive } from '../shared/types';
import { redact } from './message-text';
import { focusText, readPlan } from './tool-summary';

type RecordValue = Record<string, unknown>;
const object = (v: unknown) => v && typeof v === 'object' ? v as RecordValue : undefined;
const short = (text: unknown) => typeof text === 'string' ? redact(text).split(/\r?\n/, 1)[0].slice(0, 160) : '';

// One Codex exec can encompass several native commands. Do not create extra
// timeline messages or count the JS wrapper as another command.
export function nativeActions(value: unknown): NativeAction[] {
  const item = object(value);
  if (!item) return [];
  const failed = item.status === 'failed' || item.status === 'declined';
  if (item.type === 'FileChange') {
    return Object.keys(object(item.changes) ?? {}).map(file => ({ kind: 'file_write', summary: short(file), failed }));
  }
  if (item.type !== 'CommandExecution') return [];
  const exitCode = typeof item.exit_code === 'number' ? item.exit_code : undefined;
  const command = Array.isArray(item.command) ? item.command.at(-1) : item.command;
  const parsed = Array.isArray(item.parsed_cmd) && item.parsed_cmd.length ? item.parsed_cmd : [{}];
  return parsed.map((raw): NativeAction => {
    const part = object(raw);
    const kind = part?.type === 'read' ? 'file_read' :
      part?.type === 'search' || part?.type === 'list_files' ? 'search' : 'shell_run';
    return { kind, summary: short(part?.cmd ?? command), exitCode, failed: failed || !!exitCode };
  });
}

export function liveActivity(native: CanonicalSession, delivery?: AppDelivery): NativeLive | undefined {
  const agent = native.agent;
  if (agent !== 'codex' && agent !== 'antigravity') return;
  const index = native.metadata.openUser;
  if (typeof index !== 'number' || native.messages[index]?.role !== 'user' || native.interruption) return;
  const ticket = delivery && native.uid === delivery.agent + ':' + delivery.target ? delivery : undefined;
  const matched = ticket?.state === 'seen' && ticket.userIndex === index;
  const replies = native.messages.slice(index + 1).filter(m => m.role === 'assistant' && !m.mirrored);
  if (replies.some(m => m.phase === 'final_answer' || (m.phase !== 'commentary' && !m.toolCalls?.length && m.text.trim()))) return;
  // A delivery receipt alone isn't evidence that the agent is working.
  // A different turn can run in the same App while a delivery is queued.
  const started = Date.parse(native.messages[index].timestamp ?? '') || (matched ? ticket.created : undefined);
  if (!started || !replies.length) return;
  const tools = replies.flatMap(m => m.toolCalls ?? []);
  const pending = tools.filter(t => t.execution === 'pending');
  const current = pending.at(-1);
  const plan = tools.slice().reverse().find(t => t.name === 'update_plan' || t.name === 'update_steps');
  const step = plan && readPlan(plan)?.find(s => s.status === 'in_progress');
  const latestFocus = tools.slice().reverse().find(t => t.name === 'update_focus');
  const action = (current && toolLabel(current)) || (latestFocus && focusText(latestFocus)) || step?.title;
  return { agent, started, updated: Date.parse(native.updatedAt) || started, tools: tools.length,
    pending: pending.length, action: short(action) || undefined };
}

function toolLabel(tool: CanonicalToolCall) {
  const labels = { shell_run: '运行命令', file_read: '读取文件', search: '搜索项目',
    file_write: '编辑文件', web: '浏览网页', agent: '调用 Agent', other: '' };
  const label = labels[tool.kind];
  if (!label) return;
  if (tool.kind === 'file_read' || tool.kind === 'file_write') return label + ' ' + tool.summary.split(/[/\\]/).at(-1);
  return label;
}

// Older builds replaced native IDs with Hub UUIDs. Only recover an old row
// when its source, timestamp and text identify exactly one native assistant.
export function refreshTools(history: CanonicalMessage[], native: CanonicalSession, count: number, revision: number) {
  const byId = new Map<string, CanonicalMessage>();
  const legacy = new Map<string, CanonicalMessage | null>();
  for (const m of native.messages.slice(0, count)) {
    if (m.role !== 'assistant' || m.mirrored) continue;
    byId.set(m.id, m);
    if (m.timestamp) {
      const key = m.timestamp + '\n' + m.text;
      legacy.set(key, legacy.has(key) ? null : m);
    }
  }
  let changed = false;
  for (const old of history) {
    if (old.nativeOrigin !== native.uid || old.role !== 'assistant' || old.mirrored) continue;
    const m = old.nativeMessageId ? byId.get(old.nativeMessageId) : legacy.get(old.timestamp + '\n' + old.text);
    if (!m || m.text !== old.text || !m.toolCalls?.length || m.toolCalls.length < (old.toolCalls?.length ?? 0)) continue;
    old.nativeMessageId = m.id;
    if (JSON.stringify(old.toolCalls) === JSON.stringify(m.toolCalls)) continue;
    old.toolCalls = m.toolCalls;
    old.toolRevision = revision;
    changed = true;
  }
  return changed;
}
