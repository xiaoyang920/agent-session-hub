import type { CanonicalMessage, CanonicalSession } from '../shared/ir';
import type { AppDelivery, DirectCheckpoint } from '../shared/types';
import { quotaError } from './app-sidecar';
import { redact } from './message-text';

function clip(text: string, limit: number) {
  const clean = redact(text).trim();
  return clean.length > limit ? clean.slice(0, limit - 1) + '…' : clean;
}

export function failureReason(error: unknown, fallback = '原生任务执行失败') {
  if (quotaError(error)) return '模型额度已耗尽';
  const message = typeof error === 'string' ? error : (error as { message?: unknown })?.message;
  return typeof message === 'string' && message.trim() ? clip(message, 320) : fallback;
}

// Failures are metadata, not chat messages. Changing the native message sequence
// would invalidate the prefix checks on every existing paired conversation.
export class NativeTurn {
  private userIndex = -1;
  private turnId: unknown;
  interruption?: CanonicalSession['interruption'];

  user(index: number) {
    this.userIndex = index;
    this.interruption = undefined;
  }

  private fail(reason: string) {
    if (this.userIndex >= 0) this.interruption = { userIndex: this.userIndex, reason };
  }

  codex(p: Record<string, unknown>) {
    if (p.type === 'task_started') {
      this.turnId = p.turn_id;
      this.user(-1);
      return;
    }
    if (this.turnId && p.turn_id && p.turn_id !== this.turnId) return;
    if (p.type === 'turn_aborted') this.fail('原生任务已中止');
    if (p.type === 'task_complete' && p.error) this.fail(failureReason(p.error));
    if (p.type === 'error' && p.will_retry !== true && p.retryable !== true && (quotaError(p) || quotaError(p.error)))
      this.fail('模型额度已耗尽');
  }

  antigravity(row: Record<string, unknown>) {
    const error = row.error ?? row.message ?? row.content;
    if (row.type === 'SYSTEM_MESSAGE') {
      // System messages can also contain injected history. Only accept a
      // standalone quota notice, never quoted history or a tool failure.
      if (typeof error === 'string' && /^(?:quota exceeded|resource_exhausted|you(?: have|'ve)? (?:reached|hit) your (?:usage limit|quota)|模型额度已耗尽)/i.test(error.trim()))
        this.fail('模型额度已耗尽');
    } else if (row.type === 'ERROR' || row.type === 'FATAL_ERROR' || row.type === 'PLANNER_ERROR' ||
        (row.type === 'PLANNER_RESPONSE' && (row.error || row.status === 'ERROR' || row.status === 'FAILED'))) {
      if (row.retryable !== true && row.will_retry !== true) this.fail(failureReason(error));
    } else if (row.type === 'CANCELLED' || row.type === 'TURN_ABORTED') this.fail('原生任务已中止');
  }
}

export function checkpoint(d: AppDelivery, reason: string, messages: CanonicalMessage[]): DirectCheckpoint {
  const steps = messages.filter(m => m.role === 'assistant' && !m.mirrored);
  const progress = steps.filter(m => m.text.trim()).slice(-4).map(m => clip(m.text, 550));
  const tools = steps.flatMap(m => m.toolCalls ?? []);
  const writes = [...new Set(tools.filter(t => t.kind === 'file_write').map(t => clip(t.summary, 180)))];
  const recent = tools.slice(-8);
  const test = [...tools].reverse().find(t => t.kind === 'shell_run' &&
    /\b(?:npm (?:run )?test|pytest|cargo test|go test|node --test|pnpm test|jest|vitest|mvn test)\b/.test(t.summary));
  if (test && !recent.includes(test)) recent.unshift(test);
  const operations = recent.map(t => {
    // Do not transfer raw arguments, source listings, or entire command outputs.
    const result = t.resultPreview?.match(/(?:exit(?:ed with)?(?:_| )?code|process exited with code)[:= ]+(-?\d+)/i);
    const outcome = result ? ' · 退出码 ' + result[1] : '';
    const summary = ['file_write','file_read','shell_run','search'].includes(t.kind) ? clip(t.summary, 160) : '';
    return clip(t.name, 60) + (summary ? ' ' + summary : '') + outcome;
  });
  const details = [
    progress.length && '最近进度（可能未完成）\n' + progress.join('\n'),
    writes.length && '写入操作涉及（请核对实际文件）\n' + clip(writes.join('、'), 800),
    operations.length && '最近工具操作\n' + operations.join('\n'),
  ].filter(Boolean).join('\n');
  return { id: d.id, linkId: d.linkId, agent: d.agent, target: d.target,
    request: clip(d.request, 3000), reason, details };
}
