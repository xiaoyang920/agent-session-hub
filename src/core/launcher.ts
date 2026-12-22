import { spawn, spawnSync } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { ensureDir, findExecutable } from './paths';

const MAX_LAUNCHER_SCRIPTS = 20;
const MAX_DEEP_LINK_ENCODED_PROMPT = 1800;

let externalUrlOpener: ((url: string) => void) | null = null;

/**
 * Registers Electron's native `shell.openExternal` so deep links (`antigravity://...`)
 * launch directly through macOS NSWorkspace / Win32 ShellExecuteW with zero console flash
 * and zero shell `%` / `&` escaping issues.
 */
export function setExternalUrlOpener(opener: ((url: string) => void) | null): void {
  externalUrlOpener = opener;
}

/**
 * Builds a cross-platform `antigravity://open?prompt=...` deep link while staying safely
 * within Windows ShellExecute (~2083 char) and macOS LaunchServices URL limits.
 */
export function buildAntigravityDeepLink(promptText: string, fallbackFilePath?: string): string {
  let text = promptText.trim();
  if (encodeURIComponent(text).length > MAX_DEEP_LINK_ENCODED_PROMPT && fallbackFilePath) {
    text = `请读取跨 Agent 会话接力包并按末尾要求继续：\n${fallbackFilePath}`;
  }
  while (encodeURIComponent(text).length > MAX_DEEP_LINK_ENCODED_PROMPT && text.length > 40) {
    text = text.slice(0, Math.floor(text.length * 0.85));
  }
  return `antigravity://open?prompt=${encodeURIComponent(text)}`;
}

/**
 * Opens a custom URI scheme deep link (such as `antigravity://open?prompt=...`)
 * reliably on macOS, Windows, and Linux without `cmd.exe` percent-expansion bugs.
 */
export function launchDeepLink(url: string): boolean {
  try {
    if (externalUrlOpener) {
      externalUrlOpener(url);
      return true;
    }

    if (process.platform === 'darwin') {
      const res = spawnSync('open', [url], { timeout: 5000, stdio: 'ignore' });
      return res.status === 0;
    }

    if (process.platform === 'win32') {
      // PowerShell single-quoted string treats `%` and `&` literally (unlike cmd.exe `start`)
      const psEscaped = url.replace(/'/g, "''");
      const child = spawn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', `Start-Process '${psEscaped}'`],
        {
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
        }
      );
      child.unref();
      return true;
    }

    const child = spawn('xdg-open', [url], { detached: true, stdio: 'ignore' });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

export interface DesktopAppCandidates {
  darwin?: string[];
  win32?: string[];
  linux?: string[];
}

/**
 * Generates an OS-native terminal launcher script so launching never depends
 * on macOS AppleScript/TCC Automation permissions or fragile Windows `cmd /c start`
 * inline quote escaping.
 */
export function buildTerminalScriptContent(
  command: string,
  cwd: string | undefined,
  platform: NodeJS.Platform
): { ext: string; content: string } {
  if (platform === 'win32') {
    const lines = ['@echo off', 'chcp 65001 >nul'];
    if (cwd) {
      lines.push(`cd /d "${escapeWinBatchValue(cwd)}"`);
    }
    lines.push(command);
    return { ext: '.cmd', content: lines.join('\r\n') + '\r\n' };
  }

  const lines = ['#!/bin/zsh', 'clear'];
  if (cwd) {
    lines.push(`cd ${shellQuotePosix(cwd)}`);
  }
  lines.push(command);
  return { ext: '.command', content: lines.join('\n') + '\n' };
}

/**
 * Writes a temporary launcher script under `~/.agent-session-hub/launchers/`
 * and prunes stale scripts beyond MAX_LAUNCHER_SCRIPTS.
 */
export function writeTerminalLauncherScript(
  command: string,
  cwd?: string,
  options?: { baseDir?: string; platform?: NodeJS.Platform }
): string {
  const platform = options?.platform ?? process.platform;
  const baseDir = options?.baseDir ?? path.join(os.homedir(), '.agent-session-hub');
  const launchersDir = path.join(baseDir, 'launchers');
  ensureDir(launchersDir);

  const { ext, content } = buildTerminalScriptContent(command, cwd, platform);
  const stamp = Date.now().toString(36);
  const rand = crypto.randomBytes(3).toString('hex');
  const scriptPath = path.join(launchersDir, `launch-${stamp}-${rand}${ext}`);

  fs.writeFileSync(scriptPath, content, { encoding: 'utf-8', mode: 0o700 });
  if (platform !== 'win32') {
    try {
      fs.chmodSync(scriptPath, 0o700);
    } catch {
      // ignore chmod failures
    }
  }

  pruneLauncherScripts(launchersDir);
  return scriptPath;
}

/**
 * Cross-platform launcher to run a CLI command inside a native terminal window
 * on macOS (.command via LaunchServices), Windows (Windows Terminal or cmd.exe via UTF-8 .cmd),
 * and Linux.
 */
export function launchInTerminal(command: string, cwd?: string, baseDir?: string): boolean {
  const workDir = cwd && fs.existsSync(cwd) ? cwd : undefined;
  try {
    if (process.platform === 'darwin') {
      const scriptPath = writeTerminalLauncherScript(command, workDir, { baseDir, platform: 'darwin' });
      const res = spawnSync('open', [scriptPath], { timeout: 5000, stdio: 'ignore' });
      return res.status === 0;
    }

    if (process.platform === 'win32') {
      const scriptPath = writeTerminalLauncherScript(command, workDir, { baseDir, platform: 'win32' });
      const wtBin = findExecutable(['wt']);
      if (wtBin) {
        const args = [...(workDir ? ['-d', workDir] : []), 'cmd.exe', '/k', scriptPath];
        const child = spawn(wtBin, args, {
          detached: true,
          stdio: 'ignore',
          windowsHide: false,
        });
        child.unref();
        return true;
      }
      // Explicit empty title "" prevents cmd `start` from treating quoted scriptPath as window title
      const child = spawn('cmd.exe', ['/c', 'start', '""', 'cmd.exe', '/k', scriptPath], {
        cwd: workDir,
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
      });
      child.unref();
      return true;
    }

    // Linux fallback
    const scriptPath = writeTerminalLauncherScript(command, workDir, { baseDir, platform: 'linux' });
    const term = findExecutable(['x-terminal-emulator', 'gnome-terminal', 'konsole', 'xterm']);
    if (!term) return false;
    const termName = path.basename(term);
    const args =
      termName === 'gnome-terminal'
        ? ['--', 'bash', '-lc', `${shellQuotePosix(scriptPath)}; exec bash`]
        : ['-e', 'bash', '-lc', `${shellQuotePosix(scriptPath)}; exec bash`];
    const child = spawn(term, args, {
      cwd: workDir,
      detached: true,
      stdio: 'ignore',
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolves the first installed desktop application executable/bundle path for the current OS.
 */
export function resolveDesktopAppPath(
  candidates: DesktopAppCandidates,
  platform: NodeJS.Platform = process.platform
): string | null {
  const list =
    platform === 'darwin'
      ? candidates.darwin
      : platform === 'win32'
        ? candidates.win32
        : candidates.linux;
  if (!list || list.length === 0) return null;

  for (const raw of list) {
    if (!raw) continue;
    const expanded = expandCandidatePath(raw, platform);
    if (!expanded) continue;
    if (fs.existsSync(expanded)) {
      return expanded;
    }
    // Allow bare command names (e.g. "antigravity" or "cursor") to resolve on PATH
    if (!expanded.includes('/') && !expanded.includes('\\')) {
      const bin = findExecutable([expanded]);
      if (bin) return bin;
    }
  }
  return null;
}

/**
 * Brings an installed desktop application (Antigravity / Cursor / Codex) to foreground
 * on macOS, Windows, and Linux.
 */
export function launchDesktopApp(candidates: DesktopAppCandidates): boolean {
  try {
    const resolved = resolveDesktopAppPath(candidates, process.platform);
    if (!resolved) return false;

    if (process.platform === 'darwin') {
      const res = spawnSync('open', ['-a', resolved], { timeout: 5000, stdio: 'ignore' });
      return res.status === 0;
    }

    if (process.platform === 'win32') {
      const child = spawn(resolved, [], {
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
      });
      child.unref();
      return true;
    }

    const child = spawn(resolved, [], { detached: true, stdio: 'ignore' });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

export function shellQuotePosix(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Quotes an argument safely for Windows `.cmd` batch scripts (escapes `%` -> `%%` and `"`).
 */
export function shellQuoteWinCmd(value: string): string {
  const safe = value.replace(/%/g, '%%').replace(/"/g, '\\"');
  return `"${safe}"`;
}

export function pasteShortcutLabel(platform: NodeJS.Platform = process.platform): string {
  return platform === 'darwin' ? '⌘V' : 'Ctrl+V';
}

function escapeWinBatchValue(value: string): string {
  return value.replace(/%/g, '%%').replace(/"/g, '');
}

export function expandCandidatePath(raw: string, platform: NodeJS.Platform): string {
  const home = os.homedir();
  if (raw.startsWith('~/') || raw.startsWith('~\\')) {
    return path.join(home, raw.slice(2));
  }
  if (platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    const programFiles = process.env.ProgramFiles || process.env.PROGRAMFILES || 'C:\\Program Files';
    const programFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    return raw
      .replace(/%LOCALAPPDATA%/gi, localAppData)
      .replace(/%PROGRAMFILES\(X86\)%/gi, programFilesX86)
      .replace(/%PROGRAMFILES%/gi, programFiles)
      .replace(/%USERPROFILE%/gi, home);
  }
  return raw;
}

function pruneLauncherScripts(dir: string): void {
  try {
    const files = fs
      .readdirSync(dir)
      .filter((name) => name.startsWith('launch-'))
      .map((name) => {
        const full = path.join(dir, name);
        const mtime = fs.statSync(full).mtimeMs;
        return { full, mtime };
      })
      .sort((a, b) => b.mtime - a.mtime);

    for (const stale of files.slice(MAX_LAUNCHER_SCRIPTS)) {
      fs.rmSync(stale.full, { force: true });
    }
  } catch {
    // non-fatal cleanup
  }
}
