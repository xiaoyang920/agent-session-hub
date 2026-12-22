import fs from 'fs';
import path from 'path';
import type { CanonicalSession } from '../shared/ir';
import { randomUUID } from 'crypto';
import { redact, toolRecords } from './tool-records';
import { buildHandoffPacket, imageName, type HandoffTurn } from '../shared/handoff';
import type { TransferMode } from '../shared/types';
import { ensureDir, type PlatformPaths } from './paths';

export interface SavedHandoffFiles {
  turns: HandoffTurn[];
  irPath: string;
  markdownPath: string;
  promptFilePath: string;
  handoffPrompt: string;
}

/**
 * Local persistent storage in `~/.agent-session-hub/handoffs/`
 * storing normalized IR JSON files, full Markdown transcripts, and compact handoff prompts.
 */
export class HubStore {
  constructor(private readonly paths: PlatformPaths) {
    ensureDir(paths.hubDataDir);
    ensureDir(paths.handoffDir);
  }

  saveHandoffArtifacts(
    session: CanonicalSession,
    options?: { transferMode?: TransferMode; recentTurns?: number; extraInstruction?: string }
  ): SavedHandoffFiles {
    ensureDir(this.paths.handoffDir);
    const safeId = `${session.agent}-${session.nativeId}`.replace(/[^a-zA-Z0-9._-]/g, '_');
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const base = path.join(this.paths.handoffDir, `${safeId}-${stamp}-${randomUUID().slice(0, 8)}`);

    const irPath = `${base}.ir.json`;
    const markdownPath = `${base}.md`;
    const promptFilePath = `${base}.handoff.md`;

    const built = buildHandoffPacket(session, markdownPath, options);

    const dir = markdownPath + '.files';
    if (built.mode === 'full-history' || session.messages.some(m => m.images?.length)) {
      fs.mkdirSync(dir, { mode: 0o700 });
      session.messages.forEach((m, i) => m.images?.forEach((url, n) => {
        const image = Buffer.from(url.slice(url.indexOf(',') + 1), 'base64');
        fs.writeFileSync(path.join(dir, imageName(i, n, url)), image, { mode: 0o600 });
      }));
      if (built.mode === 'full-history') writeHistoryParts(session, dir);
    }
    fs.writeFileSync(irPath, JSON.stringify(session, null, 2), { mode: 0o600 });
    fs.writeFileSync(markdownPath, built.fullMarkdown, { mode: 0o600 });
    fs.writeFileSync(promptFilePath, built.prompt, { mode: 0o600 });

    return {
      turns: built.turns,
      irPath,
      markdownPath,
      promptFilePath,
      handoffPrompt: built.prompt,
    };
  }
}

// Split at message boundaries where possible. Even one very long tool result
// must remain readable with a target agent's limited file reader.
function writeHistoryParts(session: CanonicalSession, dir: string) {
  const index = ['# 对话与工具记录', '按消息编号检索。连续分卷中同一编号的内容按文件顺序拼接。'];
  const limit = 48000;
  let part = '';
  let first = 1;
  let last = 1;
  function flush() {
    if (!part) return;
    const filename = 'part-' + String(index.length - 1).padStart(4, '0') + '.md';
    fs.writeFileSync(path.join(dir, filename), part, { mode: 0o600 });
    index.push('- #' + first + '–#' + last + ' ' + filename);
    part = '';
  }
  session.messages.forEach((m, i) => {
    const lines = ['## #' + (i + 1) + ' ' + m.role + ' ' + (m.timestamp ?? ''), m.text];
    m.images?.forEach((url, n) => lines.push(imageName(i, n, url)));
    for (const t of m.toolCalls ?? []) {
      const detail = toolRecords.get(t);
      lines.push('### ' + t.name, detail?.input ?? redact(JSON.stringify(t.args ?? t.summary)), detail?.output ?? t.resultPreview ?? '');
    }
    let text = lines.join('\n') + '\n\n';
    if (part.length + text.length > limit) flush();
    if (!part) first = i + 1;
    last = i + 1;
    while (text.length > limit) {
      const end = /[\uD800-\uDBFF]/.test(text[limit - 1]) ? limit - 1 : limit;
      part = text.slice(0, end);
      flush();
      text = text.slice(end);
    }
    part += text;
  });
  flush();
  fs.writeFileSync(path.join(dir, 'index.md'), index.join('\n'), { mode: 0o600 });
}
