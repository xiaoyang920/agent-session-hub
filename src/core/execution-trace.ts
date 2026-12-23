import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { runLabels, type CanonicalToolCall, type ChatAgent, type RunFacts, type RunStatus } from '../shared/ir';
import { redact, toolRecords } from './tool-records';

export type ToolEvent = {
  kind: 'tool' | 'started' | 'result';
  tool: CanonicalToolCall;
  key?: string;
  exitCode?: number;
  status?: string;
  input?: string;
  output?: string;
};
export type StreamEvent = ToolEvent | { kind: 'error'; text: string };
type Entry = StreamEvent
  | { kind: 'start'; agent: ChatAgent; id: string }
  | { kind: 'progress'; text: string; append: boolean }
  | { kind: 'end'; facts: RunFacts; text: string };

export function toolEvent(tool: CanonicalToolCall, extra: Partial<ToolEvent> = {}): ToolEvent {
  return { kind: 'tool', tool, ...toolRecords.get(tool), ...extra };
}

const execute = promisify(execFile);
// This is a snapshot of the checkout, including changes made by other processes.
export async function gitStatus(cwd: string) {
  try {
    const { stdout } = await execute('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false',
      'status', '--porcelain=v1', '--no-renames', '-z', '--', '.'],
      { cwd, timeout: 2500, maxBuffer: 2 * 1024 * 1024, windowsHide: true });
    return stdout.split('\0').filter(Boolean).map(redact);
  } catch { return undefined; }
}

function short(value: string, n: number) {
  return value.length > n ? value.slice(0, n) + '…' : value;
}

export function describeRun(run: RunFacts) {
  return [run.agent + ' · ' + runLabels[run.status], run.tools + ' 项工具记录',
    run.error && short(run.error, 360),
    run.writes.length && '写入操作涉及 ' + short(run.writes.join(', '), 400),
    run.git && '结束时 Git 工作区（含已有改动）' + (short(run.git.join(', '), 440) || '干净'),
    run.lastTest, run.trace && '执行记录 ' + run.trace].filter(Boolean).join('\n');
}

// The timeline contains summaries only. The journal also acts as a restart
// checkpoint, so a killed process does not need to have flushed thread.json.
export class RunTrace {
  readonly tools: CanonicalToolCall[] = [];
  private keyed = new Map<string, number>();
  private writes = new Set<string>();
  private lastTest?: string;
  private lastError?: string;
  private fd?: number;
  private file?: string;
  private lastFlush = Date.now();
  text = '';
  fault?: string;

  constructor(dir: string, readonly id: string, readonly agent: ChatAgent, recover = false) {
    if (!/^[a-f0-9-]{36}$/.test(id)) throw Error('执行记录编号无效');
    const folder = path.join(dir, 'traces');
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    if (fs.lstatSync(folder).isSymbolicLink()) throw Error('执行记录目录不可为符号链接');
    this.file = path.join(folder, id + '.jsonl');
    if (recover) {
      try {
        if (!fs.lstatSync(this.file).isFile()) throw Error();
        const lines = fs.readFileSync(this.file, 'utf8').split('\n');
        for (const line of lines) {
          if (!line) continue;
          try { this.apply(JSON.parse(line)); }
          catch { this.fault = '部分执行记录不完整'; }
        }
        this.fd = fs.openSync(this.file, 'a');
        if (lines.at(-1)) fs.writeSync(this.fd, '\n');
      } catch {
        this.file = undefined;
        this.fault = '无法读取执行记录';
      }
    } else {
      this.fd = fs.openSync(this.file, 'wx', 0o600);
      this.record({ kind: 'start', id, agent });
      if (this.fault) { this.close(); throw Error(this.fault); }
    }
  }

  private apply(entry: Entry) {
    switch (entry.kind) {
      case 'start': return;
      case 'error': this.lastError = entry.text.slice(-600); return;
      case 'end':
        if (entry.text) this.text = entry.text;
        if (entry.facts.error) this.lastError = entry.facts.error;
        return;
      case 'progress':
        this.text = entry.append ? this.text + entry.text : entry.text;
        return;
    }
    const { tool, key, exitCode } = entry;
    const index = key ? this.keyed.get(key) : undefined;
    if (index === undefined) {
      if (key) this.keyed.set(key, this.tools.length);
      this.tools.push(tool);
    } else this.tools[index] = tool;
    if (tool.kind === 'file_write') this.writes.add(tool.summary);
    if (tool.kind === 'shell_run' && Number.isInteger(exitCode) &&
        /^(?:(?:npm|yarn|pnpm|bun|cargo|go|dotnet|mvn|gradle)\s+(?:run\s+)?test\b|(?:python3?\s+-m\s+)?pytest\b|node\s+--test\b|(?:npx\s+)?(?:jest|vitest)\b)/.test(tool.summary)) {
      this.lastTest = '测试命令 ' + tool.summary + ' · 退出码 ' + exitCode;
    }
  }

  record(entry: Entry) {
    this.apply(entry);
    if (this.fd === undefined) return;
    try {
      fs.writeFileSync(this.fd, JSON.stringify({ time: new Date().toISOString(), ...entry }) + '\n');
      if (entry.kind !== 'progress' || Date.now() - this.lastFlush >= 750) {
        fs.fsyncSync(this.fd);
        this.lastFlush = Date.now();
      }
    } catch {
      this.fault = '执行记录写入失败，请检查磁盘空间和权限';
      this.close();
    }
  }

  progress(value: string) {
    const text = redact(value);
    if (text === this.text || !text) return;
    const append = !!this.text && text.startsWith(this.text);
    this.record({ kind: 'progress', text: append ? text.slice(this.text.length) : text, append });
  }

  finish(status: RunStatus, text: string, error?: string, git?: string[]): RunFacts {
    const facts: RunFacts = { id: this.id, agent: this.agent, status, trace: this.file,
      tools: this.tools.length, writes: [...this.writes], git: git?.slice(0, 40), lastTest: this.lastTest };
    const issue = status === 'interrupted' && this.lastError ? error + ' · ' + this.lastError : error;
    if (issue) facts.error = redact(issue);
    this.record({ kind: 'end', facts: { ...facts, git }, text: redact(text) });
    this.close();
    if (this.fault) facts.error = [facts.error, this.fault].filter(Boolean).join(' · ');
    return facts;
  }

  close() {
    if (this.fd === undefined) return;
    try { fs.closeSync(this.fd); } catch { this.fault = '执行记录关闭失败'; }
    this.fd = undefined;
  }
}
