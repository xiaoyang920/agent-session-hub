import type { CanonicalMessage, CanonicalToolCall, NormalizedToolKind } from '../shared/ir';
import { focusText, readPlan, type PlanStep } from '../core/tool-summary';
export { focusText, readPlan, type PlanStep };

export const staleProgressMs = 90_000;

export const actions: Record<NormalizedToolKind, string> = {
  file_read: '查看文件', file_write: '编辑文件', shell_run: '运行命令',
  search: '搜索项目', web: '浏览网页', agent: '调用 Agent', other: '调用工具',
};

export function activityTitle(tools: CanonicalToolCall[]) {
  const work = tools.filter(t => !['update_steps', 'update_plan', 'update_focus'].includes(t.name));
  if (work.some(t => t.actions?.length || t.execution)) {
    const counts = new Map<NormalizedToolKind, number>();
    for (const tool of work) {
      for (const action of tool.actions?.length ? tool.actions : [tool]) {
        counts.set(action.kind, (counts.get(action.kind) ?? 0) + 1);
      }
    }
    const parts: string[] = [];
    for (const kind of ['file_read', 'search', 'shell_run', 'file_write', 'web', 'agent', 'other'] as const) {
      const n = counts.get(kind);
      if (!n) continue;
      parts.push(kind === 'file_read' ? '读取文件 ' + n + ' 次' :
        kind === 'search' ? '搜索 ' + n + ' 次' :
        kind === 'shell_run' ? '运行 ' + n + ' 条命令' : actions[kind] + ' ' + n + ' 次');
    }
    const failed = work.filter(t => t.execution === 'failed').length;
    if (failed) parts.push(failed + ' 项调用异常');
    return parts.join(' · ');
  }
  const labels = new Set<string>();
  for (const tool of work) {
    labels.add(actions[tool.kind] || actions.other);
  }
  return [...labels].join('、') || (tools.some(t => t.name !== 'update_focus') ? '更新任务清单' : '更新工作进度');
}

interface Activity {
  type: 'activity';
  key: string;
  tools: CanonicalToolCall[];
  plan?: PlanStep[];
  focus?: string;
}
type Block = Activity | { type: 'message'; key: string; message: CanonicalMessage; progress: boolean };
export interface DisplayTurn {
  first: CanonicalMessage;
  model?: string;
  blocks: Block[];
}

function endsReply(m: CanonicalMessage) {
  return m.phase === 'final_answer' || (m.text.trim() !== '' && m.phase !== 'commentary' && !m.toolCalls?.length);
}

function sameTurn(a: CanonicalMessage, b: CanonicalMessage) {
  return a.role === 'assistant' && b.role === 'assistant' && !a.run && !b.run && !endsReply(a)
    && a.authorAgent === b.authorAgent && a.nativeOrigin === b.nativeOrigin && !!a.mirrored === !!b.mirrored;
}

// Page on raw records, but keep the first visible answer together as new events arrive.
export function displayPage(messages: CanonicalMessage[], count: number, shared: boolean) {
  let start = Math.max(0, messages.length - count);
  while (start > 0 && start < messages.length && sameTurn(messages[start - 1], messages[start])) start--;
  const turns: DisplayTurn[] = [];
  let previous: CanonicalMessage | undefined;
  // Threads may interleave output from two native tasks. Keep chronological
  // groups separate, but surface only the latest plan for each native task.
  const plans = new Map<string, Activity>();
  const focuses = new Map<string, Activity>();
  for (const m of messages.slice(start)) {
    if (shared && /^(?:【Session Hub · 来自 |::browser-complete\{)/.test(m.text)) continue;
    const source = m.nativeOrigin ?? m.authorAgent ?? '';
    if (m.role === 'user' || m.run || m.mirrored) {
      if (source) plans.delete(source);
      else plans.clear();
    }
    if (m.text.trim() || m.role === 'user') {
      const previousFocus = focuses.get(source);
      if (previousFocus) delete previousFocus.focus;
      focuses.delete(source);
    }
    let turn = turns.at(-1);
    if (!turn || !previous || !sameTurn(previous, m) || (turn.model && m.model && turn.model !== m.model)) {
      turn = { first: m, blocks: [] };
      turns.push(turn);
    }
    turn.model ||= m.model;
    previous = m;

    const addMessage = () => {
      turn.blocks.push({ type: 'message', key: m.id, message: m, progress: !m.run && !endsReply(m) });
    };
    // Native planner text introduces the calls that follow. CLI run records
    // aggregate the entire trace with a final answer, so its tools come first.
    if (!m.run && (m.role !== 'assistant' || m.text.trim())) addMessage();
    if (m.toolCalls?.length) {
      const last = turn.blocks.at(-1);
      const block: Activity = last?.type === 'activity' ? last : { type: 'activity', key: 'tools-' + m.id, tools: [] };
      if (block !== last) turn.blocks.push(block);
      for (const tool of m.toolCalls) {
        block.tools.push(tool);
        const plan = readPlan(tool);
        if (plan) {
          const planBlock = plans.get(source);
          if (planBlock) delete planBlock.plan;
          block.plan = plan;
          plans.set(source, block);
        }
        const focus = focusText(tool);
        if (focus) {
          const previousFocus = focuses.get(source);
          if (previousFocus) delete previousFocus.focus;
          block.focus = focus;
          focuses.set(source, block);
        }
      }
    }
    if (m.run) addMessage();
    if (m.run || m.mirrored || (m.role === 'assistant' && endsReply(m))) plans.delete(source);
  }
  return { turns, hiddenEarlierCount: start };
}
