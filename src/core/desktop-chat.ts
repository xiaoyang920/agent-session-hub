import fs from 'node:fs';
import path from 'node:path';
import type { DesktopAgent } from '../shared/ir';
import type { PlatformPaths } from './paths';
import { walkFiles } from './paths';
import { launchDesktopApp } from './launcher';
import { ANTIGRAVITY_DESKTOP_APPS } from './adapters/antigravity';
import { WORKBUDDY_DESKTOP_APPS } from './adapters/workbuddy';

export interface DesktopTicket {
  agent: DesktopAgent;
  marker: string;
  request: string;
  created: number;
}

export function openDesktop(agent: DesktopAgent) {
  if (agent === 'workbuddy') return launchDesktopApp(WORKBUDDY_DESKTOP_APPS);
  return launchDesktopApp(agent === 'antigravity' ? ANTIGRAVITY_DESKTOP_APPS : {
    darwin: ['/Applications/Codex.app', '~/Applications/Codex.app', '/Applications/ChatGPT.app', '~/Applications/ChatGPT.app'],
    win32: ['%LOCALAPPDATA%\\Programs\\Codex\\Codex.exe', '%LOCALAPPDATA%\\Programs\\ChatGPT\\ChatGPT.exe'],
  });
}

export function agyLogs(root: string) {
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root, { withFileTypes: true })
    .filter(d => d.isDirectory() && /^[\w-]+$/.test(d.name))
    .map(d => ({ uid: 'antigravity:' + d.name, file: path.join(root, d.name, '.system_generated', 'logs', 'transcript.jsonl') }));
}

function wbLogs(root: string) {
  return walkFiles(
    root,
    f => f.endsWith('.jsonl') && !f.includes('__workbuddy_cli_host__') && !f.includes('workbuddy-host-cli'),
    3
  ).map(file => ({ file, uid: 'workbuddy:' + path.basename(file, '.jsonl') }));
}

// Only consider changed local files containing the exact random ticket.
// The caller also checks the normalized user message before importing anything.
export function desktopCandidates(paths: PlatformPaths, ticket: DesktopTicket) {
  const files = ticket.agent === 'antigravity'
    ? agyLogs(paths.antigravityBrainDir)
    : ticket.agent === 'workbuddy'
      ? wbLogs(paths.workbuddyProjectsDir)
      : walkFiles(paths.codexSessionsDir, f => f.endsWith('.jsonl'), 5).map(file => ({ file, uid: '' }));
  const matches: { file: string; uid: string }[] = [];
  for (const { file, uid } of files) {
    let fd: number | undefined;
    try {
      const stat = fs.statSync(file);
      if (stat.mtimeMs < ticket.created - 2000) continue;
      fd = fs.openSync(file, 'r');
      const tail = Buffer.alloc(Math.min(stat.size, 4 * 1024 * 1024));
      fs.readSync(fd, tail, 0, tail.length, stat.size - tail.length);
      if (!tail.includes(ticket.marker)) continue;
      if (uid) {
        matches.push({ file, uid });
      } else {
        const head = Buffer.alloc(Math.min(stat.size, 1024 * 1024));
        fs.readSync(fd, head, 0, head.length, 0);
        const meta = JSON.parse(head.toString('utf8').split('\n', 1)[0]);
        if (meta.type === 'session_meta' && meta.payload?.id && !meta.payload.parent_thread_id) {
          matches.push({ file, uid: 'codex:' + meta.payload.id });
        }
      }
    } catch { /* A client may still be writing or rotating its log. */ }
    finally { if (fd !== undefined) fs.closeSync(fd); }
  }
  return matches;
}
