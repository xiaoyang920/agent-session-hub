import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { CanonicalToolCall, ChatAgent } from '../shared/ir';
import { findExecutable } from './paths';
import { attachResult, readToolCall, redact } from './tool-records';

export interface ChatRun {
  agent: ChatAgent;
  cwd: string;
  prompt: string;
  nativeId?: string;
  signal: AbortSignal;
  progress: (preview: string) => void;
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

export function chatArgs(agent: ChatAgent, prompt: string, id?: string): string[] {
  if (id && !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(id)) throw new Error('无效的原生会话 ID');
  return agent === 'codex'
    ? ['exec', '--json', '--skip-git-repo-check', '--sandbox', 'workspace-write', ...(id ? ['resume', id] : []), '-']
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
  private agyStarted = false;
  private agyFinished = false;
  private agyStep?: number;

  constructor(private progress: ChatRun['progress']) {}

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
        } else if (typeof result.response === 'string') {
          this.final = result.response.trim();
        }
      } else if (step?.step_type === 'agent_response' && typeof step.text_delta === 'string') {
        if (this.agyStep !== step.step_index) this.text = '';
        this.agyStep = step.step_index;
        this.text += step.text_delta;
        this.progress(this.text);
      } else if (step?.step_type === 'tool') {
        const info = step.tool_info;
        const name = info?.name ?? step.tool_name ?? 'tool';
        if (step.state === 'ACTIVE') this.progress('正在执行 ' + name);
        if (step.state === 'DONE') {
          const tool = readToolCall({ name, arguments: JSON.stringify(info?.parameters ?? {}) }, this.files, this.commands);
          attachResult(tool, info?.error?.message ?? info?.output);
          this.tools.push(tool);
        }
      }
      return;
    }
    const id = ev.thread_id ?? ev.conversation_id ?? ev.conversationId ?? ev.session_id ?? ev.sessionId;
    if (typeof id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(id)) this.nativeId = id;
    if (ev.type === 'turn.failed' || ev.type === 'error' || ev.is_error) {
      const reason = ev.error?.message ?? ev.message ?? ev.result ?? ev.error;
      this.error = typeof reason === 'string' ? reason : 'Agent 未能完成本轮请求';
      return;
    }
    if (ev.type === 'result' && typeof ev.result === 'string') this.final = ev.result;
    if (ev.type === 'turn.completed') this.error = '';
    if (ev.type === 'item.completed') {
      const item = ev.item;
      if (item?.type === 'agent_message' && typeof item.text === 'string') this.text = item.text;
      if (item?.type === 'command_execution') {
        const tool = readToolCall({ name: 'shell', arguments: JSON.stringify({ cmd: item.command }) }, this.files, this.commands);
        attachResult(tool, 'exit code ' + item.exit_code + '\n' + (item.aggregated_output ?? ''));
        this.tools.push(tool);
      }
      if (item?.type === 'file_change' && Array.isArray(item.changes)) {
        for (const change of item.changes) {
          if (typeof change?.path !== 'string') continue;
          this.files.add(change.path);
          this.tools.push({ name: 'patch', kind: 'file_write', summary: change.path, resultPreview: item.status });
        }
      }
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
          if (b.id) this.calls.set(b.id, tool);
        }
      }
    }
    if (ev.type === 'user' && Array.isArray(ev.message?.content)) {
      for (const b of ev.message.content) {
        const tool = this.calls.get(b?.tool_use_id);
        if (tool && b.type === 'tool_result') attachResult(tool, b.content);
      }
    }
    if (this.text || this.tools.length) this.progress(this.text || '正在执行 ' + this.tools[this.tools.length - 1].name);
  }

  finish(code: number | null, stderr: string): ChatReply {
    const text = (this.final || this.text).trim();
    if (code !== 0 || !text || this.error || (this.agyStarted && !this.agyFinished)) {
      const fallback = this.agyStarted && !this.agyFinished ? 'Antigravity 的结果流中断，请先查看原会话再决定是否重试。'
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
  const args = chatArgs(run.agent, run.prompt, run.nativeId);
  const js = bin.endsWith('.js');
  const exe = js ? findExecutable(['node'])! : bin;
  if (js) args.unshift(bin);
  const dirs = [path.dirname(exe), path.join(os.homedir(), '.local', 'node', 'bin'), '/opt/homebrew/bin', '/usr/local/bin'];
  const env = { ...process.env, PATH: [process.env.PATH, ...dirs].filter(Boolean).join(path.delimiter) };
  // Pass arguments directly. No shell interpretation or automatic approval switches.
  const child = spawn(exe, args, { cwd: run.cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const stream = new ChatStream(run.progress);
  let pending = '';
  let errors = '';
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
  child.stderr.setEncoding('utf8').on('data', data => { errors = (errors + data).slice(-2000); });
  child.stdin.on('error', () => { /* Early process exit is reported on close. */ });
  const finished = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  child.stdin.end(run.agent === 'codex' ? run.prompt : undefined);
  try {
    const code = await finished;
    if (pending) stream.line(pending);
    return stream.finish(code, errors);
  } finally {
    clearTimeout(killTimer);
    run.signal.removeEventListener('abort', abort);
  }
}
