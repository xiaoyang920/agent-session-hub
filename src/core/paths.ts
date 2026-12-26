import os from 'os';
import path from 'path';
import fs from 'fs';

/**
 * Cross-platform path resolver supporting macOS, Windows, and Linux.
 */
export interface PlatformPaths {
  home: string;
  hubDataDir: string;
  handoffDir: string;
  codexSessionsDir: string;
  codexStateDbPath: string;
  antigravityBrainDir: string;
  antigravitySummariesDbPath: string;
  claudeProjectsDir: string;
  geminiCliTmpDir: string;
  cursorStorageDir: string;
  workbuddyDir: string;
  workbuddyProjectsDir: string;
  workbuddyDbPath: string;
}

export function resolvePlatformPaths(customHome?: string): PlatformPaths {
  const home = customHome ?? os.homedir();
  const isWin = process.platform === 'win32';
  const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');

  const cursorStorageDir = isWin
    ? path.join(appData, 'Cursor', 'User', 'workspaceStorage')
    : process.platform === 'darwin'
      ? path.join(home, 'Library', 'Application Support', 'Cursor', 'User', 'workspaceStorage')
      : path.join(home, '.config', 'Cursor', 'User', 'workspaceStorage');

  const hubDataDir = path.join(home, '.agent-session-hub');

  return {
    home,
    hubDataDir,
    handoffDir: path.join(hubDataDir, 'handoffs'),
    codexSessionsDir: path.join(home, '.codex', 'sessions'),
    codexStateDbPath: path.join(home, '.codex', 'state_5.sqlite'),
    antigravityBrainDir: path.join(home, '.gemini', 'antigravity', 'brain'),
    antigravitySummariesDbPath: path.join(home, '.gemini', 'antigravity', 'conversation_summaries.db'),
    claudeProjectsDir: path.join(home, '.claude', 'projects'),
    geminiCliTmpDir: path.join(home, '.gemini', 'tmp'),
    cursorStorageDir,
    workbuddyDir: path.join(home, '.workbuddy'),
    workbuddyProjectsDir: path.join(home, '.workbuddy', 'projects'),
    workbuddyDbPath: path.join(home, '.workbuddy', 'workbuddy.db'),
  };
}

export function ensureDir(dirPath: string): void {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
}

export function findExecutable(names: string[]): string | null {
  const home = os.homedir();
  const isWin = process.platform === 'win32';
  const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
  const extraDirs = isWin
    ? [
        path.join(home, '.local', 'bin'),
        path.join(appData, 'npm'),
        path.join(localAppData, 'Microsoft', 'WindowsApps'),
        path.join(localAppData, 'Programs'),
        path.join(localAppData, 'Programs', 'Antigravity', 'bin'),
        path.join(localAppData, 'Programs', 'cursor', 'resources', 'app', 'bin'),
        path.join(home, '.antigravity', 'bin'),
      ]
    : [
        path.join(home, '.local', 'bin'),
        path.join(home, '.local', 'node', 'bin'),
        '/opt/homebrew/bin',
        '/usr/local/bin',
        '/usr/bin',
      ];

  const envDirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const dirs = [...new Set([...extraDirs, ...envDirs])];
  const exts = isWin ? ['.exe', '.cmd', '.bat', ''] : [''];

  for (const dir of dirs) {
    for (const name of names) {
      for (const ext of exts) {
        const candidate = path.join(dir, name + ext);
        try {
          if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
            return candidate;
          }
        } catch {
          // ignore inaccessible paths
        }
      }
    }
  }
  return null;
}

/** Walks a directory recursively returning files matching `predicate`, safely skipping errors. */
export function walkFiles(dir: string, predicate: (filePath: string) => boolean, maxDepth = 6): string[] {
  const results: string[] = [];
  if (!fs.existsSync(dir)) return results;

  function visit(current: string, depth: number) {
    if (depth > maxDepth) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        visit(full, depth + 1);
      } else if (entry.isFile() && predicate(full)) {
        results.push(full);
      }
    }
  }

  visit(dir, 0);
  return results;
}
