import type { CanonicalToolCall, NormalizedToolKind } from '../shared/ir';
import { redact } from './message-text';

/** Classifies a raw tool name from any agent into a normalized semantic kind. */
export function classifyToolKind(toolName: string): NormalizedToolKind {
  const lower = toolName.toLowerCase();
  if (/(read_file|view_file|cat|open_file|get_file|read$)/.test(lower)) {
    return 'file_read';
  }
  if (/(write_file|edit_file|replace|patch|apply_patch|create_file|str_replace|multi_replace)/.test(lower)) {
    return 'file_write';
  }
  if (/(run_command|shell|bash|exec|terminal|command)/.test(lower)) {
    return 'shell_run';
  }
  if (/(grep|find|search|glob|list_dir|rg|ripgrep)/.test(lower)) {
    return 'search';
  }
  if (/(web|fetch|browse|url|http|browser)/.test(lower)) {
    return 'web';
  }
  if (/(subagent|agent|swarm|task|delegate)/.test(lower)) {
    return 'agent';
  }
  return 'other';
}

/** Summarizes a tool call's arguments into a concise string. */
export function summarizeToolArgs(name: string, args?: Record<string, unknown>): string {
  if (!args) return name;
  const candidateKeys = [
    'Path', 'path', 'file_path', 'filePath', 'AbsolutePath', 'TargetFile',
    'CommandLine', 'command', 'cmd',
    'query', 'Query', 'pattern', 'Pattern',
    'url', 'Url', 'Prompt', 'prompt',
  ];
  for (const key of candidateKeys) {
    const val = args[key];
    if (typeof val === 'string' && val.trim()) {
      const single = val.replace(/\s+/g, ' ').trim();
      return single.length > 140 ? single.slice(0, 140) + '…' : single;
    }
  }
  const keys = Object.keys(args).slice(0, 3);
  return keys.length ? `${name}(${keys.join(', ')})` : name;
}

export interface PlanStep {
  title: string;
  status: 'done' | 'in_progress' | 'pending' | 'failed' | 'skipped' | 'unknown';
}

export function readPlan(tool: CanonicalToolCall): PlanStep[] | undefined {
  if (tool.name !== 'update_steps' && tool.name !== 'update_plan') return;
  let items = tool.name === 'update_steps' ? tool.args?.steps : tool.args?.plan;
  // Antigravity serializes the array as JSON. Codex supplies structured arguments.
  if (typeof items === 'string') {
    try { items = JSON.parse(items); } catch { return; }
  }
  if (!Array.isArray(items)) return;
  const steps: PlanStep[] = [];
  for (const item of items) {
    const title = item?.title ?? item?.step;
    if (typeof title !== 'string' || !title.trim()) return;
    const status = item.status;
    steps.push({
      title: redact(title.trim()),
      status: status === 'completed' || status === 'done' ? 'done'
        : status === 'in_progress' || status === 'pending' || status === 'failed' || status === 'skipped' ? status : 'unknown',
    });
  }
  return steps;
}

export function focusText(tool: CanonicalToolCall) {
  const focus = tool.args?.focus;
  return tool.name === 'update_focus' && typeof focus === 'string' ? redact(focus.trim()) : '';
}
