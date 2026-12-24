import { redact } from './message-text';
export { redact };
import type { CanonicalToolCall } from '../shared/ir';
import { classifyToolKind, summarizeToolArgs } from './tool-summary';

// Keep large tool logs out of Electron IPC, clipboard, and paginated MCP results.
// Only the on-disk high-fidelity exporter reads these details.
export const toolRecords = new WeakMap<CanonicalToolCall, { input?: string; output?: string }>();

export function attachResult(tool: CanonicalToolCall, raw: unknown) {
  const value = Array.isArray(raw)
    ? raw.map(part => typeof part === 'string' ? part : part?.text).filter(Boolean).join('\n')
    : typeof raw === 'string' ? raw : '';
  if (!value) return;
  const output = redact(value);
  toolRecords.set(tool, { ...toolRecords.get(tool), output });
  const clean = output.replace(/^Script completed\r?\nWall time [^\n]*\nOutput:\s*/gm, '').trim();
  tool.resultPreview = clean.length > 600 ? clean.slice(0, 200) + '\n…\n' + clean.slice(-390) : clean;
}

export function readToolCall(payload: Record<string, unknown>, files: Set<string>, commands: Set<string>): CanonicalToolCall {
  const name = String(payload.name || 'tool');
  const input = redact(String(payload.arguments ?? payload.input ?? ''));
  let args: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(input);
    if (parsed && typeof parsed === 'object') args = parsed;
  } catch { /* Raw shell, patch or custom JavaScript input. Never evaluate it. */ }

  const paths = new Set<string>();
  for (const key of ['Path', 'path', 'file_path', 'filePath', 'AbsolutePath', 'TargetFile']) {
    const v = args[key];
    if (typeof v === 'string' && v.trim()) paths.add(v.trim());
  }
  const cmd = args.cmd ?? args.command ?? args.CommandLine;
  const raw = typeof cmd === 'string' ? cmd : input.replace(/\\n/g, '\n');
  for (const match of raw.matchAll(/\*\*\* (?:Update File|Add File|Delete File|Move to): ([^\r\n"'`]+)/g)) {
    paths.add(match[1].trim());
  }
  const patch = paths.size > 0 && raw.includes('*** ');
  if (!patch) {
    // A path mentioned in a command is a lead, not proof that the file was changed.
    for (const match of raw.matchAll(/(?:^|[\s"'`(=])((?:[\w@.+-]+\/|\/)*[\w@+-][\w@.+-]*\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|swift|vue|css|html|json|toml|ya?ml|md|sql|sh|c|cpp|h|rb|php|xml|gradle|dart|cs))(?=$|[\s"'`),:;|])/gim)) {
      paths.add(match[1]);
    }
  }
  for (const f of paths) {
    files.delete(f);
    files.add(f);
  }
  const command = typeof cmd === 'string' ? cmd :
    raw.match(/\bcmd["']?\s*:\s*["'`]([^"'`\n]+)/)?.[1] ??
    raw.match(/(?:^|["'`])((?:git|cat|npm|pnpm|yarn|pytest|python3?|go|cargo|sed|rg|head|tail|ls|mvn|gradle|make)\s[^\n"`]+)/)?.[1];
  if (command) commands.add(command.trim().slice(0, 240));
  const summary = patch ? [...paths].join(', ') : command || [...paths].join(', ') ||
    (Object.keys(args).length ? summarizeToolArgs(name, args) : raw.split('\n')[0] || name);
  const tool: CanonicalToolCall = {
    name,
    kind: patch ? 'file_write' : command ? 'shell_run' : classifyToolKind(name),
    summary: summary.replace(/\s+/g, ' ').slice(0, 220),
    args: input.length <= 2000 && Object.keys(args).length ? args : { input: input.slice(0, 300) },
  };
  toolRecords.set(tool, { input });
  return tool;
}
