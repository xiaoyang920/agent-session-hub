import type { CanonicalMessage, CanonicalToolCall } from '../shared/ir';
import { redact } from './message-text';
import { readToolCall, toolRecords } from './tool-records';
import { classifyToolKind, focusText, readPlan, summarizeToolArgs, type PlanStep } from './tool-summary';

// This module also runs in the standalone hooks. Only public progress and
// explicit tool fields enter the collector, never entire native event objects.
type Row = Record<string, unknown>;
type Operation = {
  id?: string;
  kind: CanonicalToolCall['kind'];
  label: string;
  code?: number;
  command?: boolean;
  failure?: string;
  late?: boolean;
};
export interface ActivityState {
  pendingTools?: Operation[];
  activitySent?: boolean;
}

function clean(value: string) {
  return redact(value)
    .replace(/(--?(?:token|api[-_]?key|password|secret|cookie|authorization)\s+)(?:"[^"]*"|'[^']*'|\S+)/gi, '$1[已隐藏]')
    .replace(/(https?:\/\/)[^/\s@]+@/gi, '$1[已隐藏]@');
}

function clip(value: string, length: number) {
  return value.length <= length ? value : value.slice(0, Math.max(0, length - 1)) + '…';
}

function compact(value: string, limit = 180) {
  return clip(clean(value).replace(/\s+/g, ' ').trim(), limit);
}

function record(value: unknown): Row | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Row : undefined;
}

function idOf(row: Row, generic = false) {
  const id = row.tool_call_id ?? row.call_id ?? (generic ? undefined : row.id);
  return typeof id === 'string' || typeof id === 'number' ? String(id) : undefined;
}

function outputText(value: unknown): string {
  if (Array.isArray(value)) return value.map(v => typeof v === 'string' ? v : record(v)?.text).filter(Boolean).join('\n');
  if (typeof value === 'string') return value;
  return value == null ? '' : JSON.stringify(value);
}

const testCommand = /\b(?:(?:npm|pnpm|yarn|bun|cargo|go|dotnet|mvn|gradle)\s+(?:run\s+)?test\b|pytest\b|node\s+--test\b|jest\b|vitest\b)/i;
const exitPattern = /(?:process exited with code|exit(?:ed with)?(?:_| )?code)["':= ]+(-?\d+)/i;

function outcome(op: Operation, text: string, row: Row) {
  const explicit = row.exit_code ?? row.exitCode ?? record(row.metadata)?.exit_code;
  const code = explicit ?? (op.command ? text.slice(0, 512).match(exitPattern)?.[1] : undefined);
  if (/^-?\d+$/.test(String(code))) op.code = Number(code);
  if (op.code || row.is_error === true || row.error || row.status === 'FAILED' || row.status === 'ERROR') {
    // Only error categories, never arbitrary lines of stdout or source code.
    op.failure = text.match(/\b(?:EACCES|ENOENT|EPERM|ETIMEDOUT|ECONNREFUSED|[a-z]+Error|TS\d{4,5}|permission denied|command not found|no such file or directory)\b/i)?.[0] || '失败';
  }
}

function operation(tool: CanonicalToolCall, id?: string, workspace?: string): Operation {
  let kind = tool.kind;
  let label = tool.summary;
  if (kind === 'shell_run') {
    const command = tool.args?.cmd ?? tool.args?.command ?? tool.args?.CommandLine;
    if (typeof command === 'string') label = command;
    else if (tool.args?.input && !/^(?:git|cat|npm|pnpm|yarn|pytest|python3?|go|cargo|sed|rg|head|tail|ls|mvn|gradle|make)\s/.test(label)) {
      // A custom exec payload can be an entire JavaScript program.
      label = tool.name;
    }
    // Never inline script bodies, heredocs, or the contents of a patch.
    label = label.split(/\r?\n|<<|(?:^|\s)-(?:c|e|Command)\s/i, 1)[0];
    if (/^\s*(?:rg|grep|find|git grep)\s/.test(label)) kind = 'search';
    if (/^\s*(?:cat|head|tail|sed)\s/.test(label)) kind = 'file_read';
    label = label.replace(/(^|[;&|]\s*)(echo|printf|export|env)\b.*/i, '$1$2');
  } else if (!['file_read', 'file_write', 'search'].includes(kind)) {
    label = tool.name;
  }
  if (workspace) label = label.replaceAll(workspace + '/', '').replaceAll(workspace + '\\', '');
  return { id, kind, command: tool.kind === 'shell_run', label: compact(label || tool.name) };
}

function uniqueRecent(items: string[]) {
  return [...new Set(items.slice().reverse())];
}

function formatPlan(plan: PlanStep[]) {
  const marks: Record<PlanStep['status'], string> = {
    done: '已完成', in_progress: '进行中', pending: '待办', failed: '未完成', skipped: '已跳过', unknown: '未知',
  };
  return plan.length ? (['in_progress', 'failed', 'pending', 'unknown', 'skipped', 'done'] as const).flatMap(status =>
    plan.filter(s => s.status === status).map(s => marks[s.status] + ' ' + compact(s.title, 120))).join('、') : '已清空';
}

export class NativeActivity {
  private pending: Operation[];
  private operations: Operation[] = [];
  private progress: string[] = [];
  private plan?: PlanStep[];
  private sent: boolean;
  private currentTaskActivity = false;
  private entries: string[] = [];

  constructor(state: ActivityState = {}, private archive = false, private workspace?: string) {
    this.pending = (state.pendingTools ?? []).map(op => ({ ...op, late: true }));
    this.sent = !!state.activitySent;
  }

  user() {
    this.pending = [];
    this.sent = false;
    this.currentTaskActivity = false;
  }

  save(state: ActivityState) {
    // Keep the full positional queue until the next planner batch. Dropping
    // a prefix would associate the next GENERIC result with the wrong tool.
    state.pendingTools = this.pending;
    state.activitySent = this.sent || this.currentTaskActivity;
  }

  get alreadySent() { return this.sent; }
  get hasActivity() { return !!(this.operations.length || this.progress.length || this.plan); }
  get trace() { return this.entries.join(''); }

  private log(entry: Row) {
    if (this.archive) this.entries.push(JSON.stringify(entry) + '\n');
  }

  note(text: unknown) {
    if (typeof text !== 'string' || !text.trim() || /\[Session Hub \/ app history\]|【Session Hub · 来自 |^::browser-complete\{/.test(text)) return;
    this.currentTaskActivity = true;
    this.progress.push(compact(text, 550));
    this.log({ kind: 'progress', text: clean(text) });
  }

  private add(tool: CanonicalToolCall, id?: string) {
    this.currentTaskActivity = true;
    const op = operation(tool, id, this.workspace);
    const plan = readPlan(tool);
    const focus = focusText(tool);
    if (plan) this.plan = plan;
    else if (focus) this.note(focus);
    else this.operations.push(op);
    return op;
  }

  // Use identical priorities for the initial pairing snapshot and the Hub's
  // saved interruption preview, even if no hook is currently running.
  collect(messages: CanonicalMessage[], interrupted = false) {
    for (const m of messages) {
      if (m.role !== 'assistant' || m.mirrored) continue;
      if (interrupted || m.phase === 'commentary' || m.toolCalls?.length) this.note(m.text);
      for (const tool of m.toolCalls ?? []) {
        const op = this.add(tool);
        if (tool.resultPreview) outcome(op, tool.resultPreview, {});
      }
    }
    return this;
  }

  private complete(op: Operation, row: Row, output: unknown) {
    const text = outputText(output);
    const meta = record(output);
    outcome(op, text, meta ? { ...meta, ...row } : row);
    if (op.late) {
      this.currentTaskActivity = true;
      this.operations.push(op);
    }
    if (this.archive) this.log({ kind: 'result', id: op.id, label: op.label, code: op.code, failure: op.failure, output: clean(text) });
  }

  private result(row: Row, id: string | undefined, generic = false) {
    const index = generic && !id ? 0
      : this.pending.findIndex(op => !!id && op.id === id);
    if (index < 0 || !this.pending[index]) return;
    const [op] = this.pending.splice(index, 1);
    this.complete(op, row, row.output ?? row.result ?? row.content);
  }

  codex(p: Row) {
    if (p.type === 'function_call_output' || p.type === 'custom_tool_call_output') {
      this.result(p, idOf(p));
      return;
    }
    if (p.type !== 'function_call' && p.type !== 'custom_tool_call') return;
    const tool = readToolCall(p, new Set(), new Set());
    if (tool.name === 'update_plan' && typeof p.arguments === 'string') {
      // Canonical tool previews may truncate long plans. Read the native array here.
      try { tool.args = record(JSON.parse(p.arguments)); } catch { /* malformed plan */ }
    }
    const id = idOf(p);
    const op = this.add(tool, id);
    if (id) this.pending.push(op);
    if (this.archive) this.log({ kind: 'call', id, name: tool.name, input: clean(toolRecords.get(tool)?.input ?? '') });
  }

  antigravity(row: Row) {
    if (row.type === 'GENERIC' || row.type === 'TOOL_RESPONSE' || row.type === 'TOOL_RESULT') {
      const generic = row.type === 'GENERIC';
      this.result(row, idOf(row, generic), generic);
      return;
    }
    if (row.type !== 'PLANNER_RESPONSE' || !Array.isArray(row.tool_calls) || !row.tool_calls.length) return;
    this.note(row.content);
    // GENERIC responses are positional within the latest planner batch.
    this.pending = [];
    for (const item of row.tool_calls) {
      const t = record(item);
      if (!t || typeof t.name !== 'string') continue;
      const args = record(t.args);
      const id = idOf(t);
      const op = this.add({ name: t.name, kind: classifyToolKind(t.name), args, summary: summarizeToolArgs(t.name, args) }, id);
      if (this.archive) this.log({ kind: 'call', id, name: t.name, input: clean(JSON.stringify(args ?? {})) });
      if (t.result != null || t.output != null || t.exit_code != null) this.complete(op, t, t.result ?? t.output);
      else this.pending.push(op);
    }
  }

  workbuddy(row: Row) {
    if (row.type === 'function_call_result') {
      const id = typeof row.callId === 'string' ? row.callId : idOf(row);
      const out = row.output;
      const text = typeof out === 'string'
        ? out
        : out && typeof out === 'object' && typeof (out as Row).text === 'string'
          ? String((out as Row).text)
          : outputText(out);
      const status = typeof row.status === 'string' ? row.status.toLowerCase() : '';
      const flagged: Row = status === 'error' || status === 'failed'
        ? { ...row, is_error: true, output: text }
        : { ...row, output: text };
      this.result(flagged, id);
      return;
    }
    if (row.type !== 'function_call' || typeof row.name !== 'string') return;
    let args: Row | undefined;
    if (typeof row.arguments === 'string' && row.arguments.trim()) {
      try { args = record(JSON.parse(row.arguments)); } catch { args = undefined; }
    } else {
      args = record(row.arguments);
    }
    const id = typeof row.callId === 'string' ? row.callId : idOf(row);
    const op = this.add(
      { name: row.name, kind: classifyToolKind(row.name), args, summary: summarizeToolArgs(row.name, args) },
      id
    );
    if (id) this.pending.push(op);
    if (this.archive) {
      this.log({ kind: 'call', id, name: row.name, input: clean(typeof row.arguments === 'string' ? row.arguments : JSON.stringify(args ?? {})) });
    }
  }

  summary(interrupted = false, trace?: string) {
    if (!this.hasActivity) return '';
    const ops = this.operations;
    const size = ops.length + (this.plan?.length ?? 0) + this.progress.length;
    const limit = interrupted ? 4400 : Math.min(1500, 500 + size * 55);
    const suffix = trace ? '\n本机详情（按需读取） ' + trace : '';
    const sections: [string, string, number][] = [];
    const lines = (items: Operation[]) => uniqueRecent(items.map(op =>
      (op.late ? '补回结果 ' : '') + op.label + (op.code !== undefined ? ' · 退出码 ' + op.code : '') +
      (op.failure ? ' · ' + op.failure : ''))).join('、');
    const tests = new Set(ops.filter(o => o.command && testCommand.test(o.label)));
    const writes = ops.filter(o => o.kind === 'file_write');
    const failures = ops.filter(o => o.failure && !tests.has(o) && o.kind !== 'file_write');
    const remaining = ops.filter(o => !o.failure && !tests.has(o) && o.kind !== 'file_write');
    const group = (kind: Operation['kind']) => lines(remaining.filter(o => o.kind === kind));
    const progress = uniqueRecent(this.progress).slice(0, interrupted ? 4 : 2).map(s => clip(s, interrupted ? 210 : 155)).reverse().join(' → ');
    if (interrupted) sections.push(['最近进度', progress, 850]);
    sections.push(['写入涉及（待核对）', lines(writes), 700], ['测试', lines([...tests]), 600],
      ['失败', lines(failures), 600], ['最新任务', this.plan ? formatPlan(this.plan) : '', 750]);
    if (!interrupted) sections.push(['进度', progress, 320]);
    sections.push(['命令', group('shell_run'), 480], ['读取', group('file_read'), 360], ['搜索', group('search'), 300],
      ['其他', lines(remaining.filter(o => ['agent','other','web'].includes(o.kind))), 120]);
    // Reserve room for each high-priority fact before spending the remainder
    // on verbose details. Reads and searches yield first.
    const active = sections.filter(([, text]) => text);
    let available = limit - suffix.length;
    const result: string[] = [];
    for (const [i, [label, text, max]] of active.entries()) {
      const reserve = active.slice(i + 1).reduce((n, [key, value]) =>
        n + (['写入涉及（待核对）', '测试', '失败', '最新任务'].includes(key) ? Math.min(92, value.length) + key.length + 2 : 0), 0);
      const length = Math.min(max, available - reserve - label.length - 2);
      if (length < 8) continue;
      const line = label + ' ' + clip(text, length);
      result.push(line);
      available -= line.length + 1;
    }
    return result.join('\n') + suffix;
  }
}
