import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { CanonicalToolCall, ChatAgent } from '../shared/ir';
import { findExecutable } from './paths';
import { toolEvent, type StreamEvent } from './execution-trace';
import { attachResult, readToolCall, redact } from './tool-records';

export interface ChatRun {
  agent: ChatAgent;
  cwd: string;
  prompt: string;
  images?: string[];
  nativeId?: string;
  signal: AbortSignal;
  progress: (preview: string, activity?: boolean) => void;
  event?: (event: StreamEvent) => void;
}

export interface ChatReply {
  nativeId?: string;
  text: string;
  tools: CanonicalToolCall[];
  files: string[];
}

export type ChatRunner = (run: ChatRun) => Promise<ChatReply>;

export function chatExecutable(agent: ChatAgent): string | null {
  const bin = findExecutable([agent === 'codex' ? 'codex' : 'agy']);
  if (bin && !/\.(bat|cmd)$/i.test(bin)) return bin;
  if (agent === 'codex' && process.platform === 'darwin') {
    for (const root of ['/Applications', path.join(os.homedir(), 'Applications')]) {
      for (const relative of ['ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
        'Codex.app/Contents/Resources/codex']) {
        const candidate = path.join(root, relative);
        if (fs.existsSync(candidate)) return candidate;
      }
    }
  }
  if (agent === 'codex' && bin && process.platform === 'win32') {
    const js = path.join(path.dirname(bin), 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
    if (fs.existsSync(js) && findExecutable(['node'])) return js;
  }
  return null;
}

export function chatArgs(agent: ChatAgent, prompt: string, id?: string, images?: string[]): string[] {
  if (id && !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(id)) throw new Error('无效的原生会话 ID');
  const imgFlags = agent === 'codex' && images?.length ? images.flatMap(file => ['-i', file]) : [];
  return agent === 'codex'
    ? ['exec', '--json', '--skip-git-repo-check', '--sandbox', 'workspace-write', ...(id ? ['resume', id] : []), ...imgFlags, '-']
    : ['--output-format', 'stream-json', '--disable-slash-commands', ...(id ? ['--conversation', id] : []), '--print', prompt];
}

// Consume only public assistant text and tool events. Never forward whole JSON events.
export class ChatStream {
  private nativeId?: string;
  private final = '';
  private text = '';
  private error = '';
  private tools: CanonicalToolCall[] = [];
  private files = new Set<string>();
  private commands = new Set<string>();
  private calls = new Map<string, CanonicalToolCall>();
  private openTurn = false;
  private agyTools = new Map<number, { name: string; params: unknown }>();
  private agyStarted = false;
  private agyFinished = false;
  private agyStep?: number;

  constructor(private progress: ChatRun['progress'], private event?: ChatRun['event']) {}

  private emitTool(name: string, params: unknown, output: unknown, started: boolean,
      key?: string, code?: unknown, status?: string) {
    const input = typeof params === 'string' ? params : JSON.stringify(params ?? {});
    const tool = readToolCall({ name, arguments: input }, this.files, this.commands);
    if (output != null) attachResult(tool, typeof output === 'string' ? output : JSON.stringify(output));
    const exitCode = typeof code === 'number' ? code : undefined;
    this.event?.(toolEvent(tool, { kind: started ? 'started' : 'tool', key, status, exitCode }));
    if (started) this.progress('正在执行 ' + name, true);
    else this.tools.push(tool);
  }

  line(line: string) {
    let ev;
    try { ev = JSON.parse(line); } catch { return; }
    if (!ev || typeof ev !== 'object') return;
    // agy stream-json uses event-specific envelopes, not Codex item events.
    if (ev.event === 'init' || ev.event === 'step_update' || ev.event === 'result') {
      this.agyStarted = true;
      const step = ev.step_update;
      const id = ev.result?.conversation_id ?? ev.conversation_id ?? step?.conversation_id;
      if (typeof id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(id)) {
        if (this.nativeId && this.nativeId !== id) {
          this.error = 'Antigravity 返回了不一致的会话 ID，未合并回复。';
          return;
        }
        this.nativeId = id;
      }
      if (ev.event === 'result') {
        this.agyFinished = true;
        const result = ev.result;
        if (result?.status !== 'SUCCESS') {
          const reason = result?.error?.message ?? result?.error;
          this.error = typeof reason === 'string' && reason ? reason : 'Antigravity 未成功完成本轮请求。';
          this.event?.({ kind: 'error', text: redact(this.error) });
        } else if (typeof result.response === 'string') {
          this.final = result.response.trim();
          if (this.final !== this.text) this.progress(this.final);
        }
      } else if (step?.step_type === 'agent_response' && typeof step.text_delta === 'string') {
        if (this.agyStep !== step.step_index) this.text = '';
        this.agyStep = step.step_index;
        this.text += step.text_delta;
        this.progress(this.text);
      } else if (step?.step_type === 'tool') {
        const info = step.tool_info;
        const active = this.agyTools.get(step.step_index);
        const name = info?.name ?? step.tool_name ?? active?.name ?? 'tool';
        const params = info?.parameters ?? active?.params;
        if (['ACTIVE', 'DONE', 'ERROR', 'FAILED'].includes(step.state)) {
          const output = info?.error ? { error: info.error, output: info.output } : info?.output;
          if (step.state === 'ACTIVE' && step.step_index != null) this.agyTools.set(step.step_index, { name, params });
          else this.agyTools.delete(step.step_index);
          this.emitTool(name, params, output, step.state === 'ACTIVE',
            step.step_index == null ? undefined : String(step.step_index),
            info?.exit_code ?? info?.output?.exit_code, step.state);
        }
      }
      return;
    }
    const id = ev.thread_id ?? ev.conversation_id ?? ev.conversationId ?? ev.session_id ?? ev.sessionId;
    if (typeof id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(id)) this.nativeId = id;
    if (ev.type === 'turn.failed' || ev.type === 'error' || ev.is_error) {
      const reason = ev.error?.message ?? ev.message ?? ev.result ?? ev.error;
      this.error = typeof reason === 'string' ? reason : 'Agent 未能完成本轮请求';
      this.event?.({ kind: 'error', text: redact(this.error) });
      return;
    }
    if (ev.type === 'result' && typeof ev.result === 'string') {
      this.final = ev.result;
      this.progress(this.final);
    }
    if (ev.type === 'turn.started') this.openTurn = true;
    if (ev.type === 'turn.completed') {
      this.openTurn = false;
      this.error = '';
    }
    if (ev.type === 'item.completed' || ev.type === 'item.started' || ev.type === 'item.updated') {
      const item = ev.item;
      const started = ev.type !== 'item.completed';
      if (item?.type === 'agent_message' && typeof item.text === 'string') this.text = item.text;
      if (item?.type === 'command_execution') {
        const output = item.aggregated_output ?? '';
        this.emitTool('shell', { cmd: item.command }, started ? output : 'exit code ' + item.exit_code + '\n' + output,
          started, item.id, item.exit_code, item.status);
      }
      if (item?.type === 'file_change' && Array.isArray(item.changes)) {
        for (const change of item.changes) {
          if (typeof change?.path !== 'string') continue;
          this.emitTool('patch', change, item.status, started, item.id && item.id + '/' + change.path, undefined, item.status);
        }
      }
      if (item?.type === 'mcp_tool_call' || item?.type === 'dynamic_tool_call') {
        this.emitTool([item.server, item.tool].filter(Boolean).join('/') || 'tool', item.arguments,
          item.error ?? item.result ?? item.content_items, started, item.id, undefined, item.status);
      }
      if (item?.type === 'web_search') this.emitTool('web_search', { query: item.query }, item.action, started, item.id);
    }
    if (ev.type === 'assistant' || (ev.type === 'message' && ev.role === 'assistant')) {
      const content = ev.message?.content ?? ev.content ?? ev.text;
      if (typeof content === 'string') this.text = ev.delta ? this.text + content : content;
      if (Array.isArray(content)) {
        const text = content.filter(b => b?.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n');
        if (text) this.text = text;
        for (const b of content) {
          if (b?.type !== 'tool_use') continue;
          const tool = readToolCall({ name: b.name, arguments: JSON.stringify(b.input ?? {}) }, this.files, this.commands);
          this.tools.push(tool);
          this.event?.(toolEvent(tool, { kind: 'started', key: b.id }));
          if (b.id) this.calls.set(b.id, tool);
        }
      }
    }
    if (ev.type === 'user' && Array.isArray(ev.message?.content)) {
      for (const b of ev.message.content) {
        const tool = this.calls.get(b?.tool_use_id);
        if (tool && b.type === 'tool_result') {
          attachResult(tool, typeof b.content === 'string' ? b.content : JSON.stringify(b.content));
          this.event?.(toolEvent(tool, { kind: 'result', key: b.tool_use_id }));
        }
      }
    }
    if (this.text) this.progress(this.text);
    else if (this.tools.length) this.progress('已执行 ' + this.tools[this.tools.length - 1].name, true);
  }

  finish(code: number | null, stderr: string): ChatReply {
    const text = (this.final || this.text).trim();
    if (code !== 0 || !text || this.error || this.openTurn || (this.agyStarted && !this.agyFinished)) {
      const fallback = this.openTurn ? 'Codex 的结果流中断，请核对工作区和执行记录。'
        : this.agyStarted && !this.agyFinished ? 'Antigravity 的结果流中断，请先查看原会话再决定是否重试。'
        : '未解析到回复，请先核对原会话，避免重复执行。';
      throw new Error(redact(this.error || stderr.trim().slice(-600) || fallback));
    }
    return { nativeId: this.nativeId, text, tools: this.tools, files: [...this.files] };
  }
}

export const runChat: ChatRunner = run => runChatProcess(run, chatExecutable(run.agent));

export async function runChatProcess(run: ChatRun, bin: string | null): Promise<ChatReply> {
  run.signal.throwIfAborted();
  if (!bin) throw new Error('未找到 ' + (run.agent === 'codex' ? 'Codex' : 'agy') + ' CLI，请安装并登录。');
  const args = chatArgs(run.agent, run.prompt, run.nativeId, run.images);
  const js = bin.endsWith('.js');
  const exe = js ? findExecutable(['node'])! : bin;
  if (js) args.unshift(bin);
  const dirs = [path.dirname(exe), path.join(os.homedir(), '.local', 'node', 'bin'), '/opt/homebrew/bin', '/usr/local/bin'];
  const env = { ...process.env, PATH: [process.env.PATH, ...dirs].filter(Boolean).join(path.delimiter) };
  // Pass arguments directly. No shell interpretation or automatic approval switches.
  const child = spawn(exe, args, { cwd: run.cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const stream = new ChatStream(run.progress, run.event);
  let pending = '';
  const diagnostics: string[] = [];
  let killTimer: NodeJS.Timeout | undefined;
  const abort = () => {
    child.kill('SIGTERM');
    killTimer = setTimeout(() => child.kill('SIGKILL'), 3000);
  };
  run.signal.addEventListener('abort', abort, { once: true });
  child.stdout.setEncoding('utf8').on('data', chunk => {
    const lines = (pending + chunk).split('\n');
    pending = lines.pop()!;
    for (const line of lines) stream.line(line);
  });
  child.stderr.setEncoding('utf8').on('data', data => diagnostics.push(data));
  child.stdin.on('error', () => { /* Early process exit is reported on close. */ });
  const finished = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  child.stdin.end(run.agent === 'codex' ? run.prompt : undefined);
  try {
    const code = await finished;
    if (pending) stream.line(pending);
    // Redact before taking a short UI excerpt, even for secrets spanning chunks.
    const errors = redact(diagnostics.join('').trim());
    try { return stream.finish(code, errors); }
    catch (error) {
      if (errors) run.event?.({ kind: 'error', text: errors });
      throw error;
    }
  } finally {
    clearTimeout(killTimer);
    run.signal.removeEventListener('abort', abort);
  }
}
