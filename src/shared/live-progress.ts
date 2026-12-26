import type { NativeLive } from './types';

export const staleProgressMs = 90_000;
const expiryMs = 5 * 60_000;

// Leave the description visible for a long approval or question. A request
// for elevated permissions alone never proves that an approval dialog is open.
export function liveExpired(item: NativeLive, now: number) {
  const extended = item.wait && item.wait.kind !== 'command';
  return now - item.updated >= (extended ? 30 * 60_000 : expiryMs);
}

export function liveState(item: NativeLive, now: number) {
  const wait = item.wait;
  const age = wait ? now - wait.since : 0;
  const stale = now - item.updated >= staleProgressMs;
  if (wait?.kind === 'question') return { label: '等待回答', attention: true, detail: wait };
  if (wait?.kind === 'permission' && age >= 6000)
    return { label: '可能需要确认', attention: true, detail: wait };
  if (stale) return { label: '等待新进度', attention: true, detail: wait };
  return { label: item.tools ? '正在执行' : '处理中', attention: false,
    detail: age >= 15_000 ? wait : undefined };
}
