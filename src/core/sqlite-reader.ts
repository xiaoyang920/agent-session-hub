import { execFileSync } from 'child_process';
import fs from 'fs';

type SqlJsStatic = {
  Database: new (data?: ArrayLike<number> | Buffer | null) => {
    exec: (sql: string) => Array<{ columns: string[]; values: unknown[][] }>;
    close: () => void;
  };
};

let cachedSqlJs: SqlJsStatic | null = null;
let sqlJsInitAttempted = false;

/**
 * Pre-initializes pure-WASM `sql.js` for Windows (and any OS without `sqlite3` CLI).
 * Safe to call at app startup; completely non-blocking if `sqlite3` CLI is present.
 */
export async function initSqliteFallback(): Promise<void> {
  if (sqlJsInitAttempted) return;
  sqlJsInitAttempted = true;
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const initSqlJs = require('sql.js') as () => Promise<SqlJsStatic>;
    cachedSqlJs = await initSqlJs();
  } catch {
    cachedSqlJs = null;
  }
}

/**
 * Executes a read-only SQLite query safely across macOS, Windows, and Linux
 * without ever locking live WAL databases belonging to Codex or Antigravity.
 */
export function querySqliteReadOnly<T = Record<string, unknown>>(dbPath: string, sql: string): T[] {
  if (!fs.existsSync(dbPath)) return [];

  // Strategy 1 (macOS / Linux): native `sqlite3 -json` with URI read-only mode (reads WAL live, never writes)
  if (process.platform !== 'win32') {
    try {
      const uri = `file:${dbPath}?mode=ro`;
      const stdout = execFileSync('sqlite3', ['-json', uri, sql], {
        encoding: 'utf-8',
        timeout: 3000,
        maxBuffer: 16 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      if (stdout) {
        const parsed = JSON.parse(stdout);
        if (Array.isArray(parsed)) return parsed as T[];
      }
    } catch {
      // Fall through to sql.js
    }
  }

  // Strategy 2 (Windows & universal fallback): pure-WASM sql.js on in-memory DB copy
  if (cachedSqlJs) {
    try {
      const bytes = fs.readFileSync(dbPath);
      const db = new cachedSqlJs.Database(bytes);
      try {
        const results = db.exec(sql);
        if (!results.length) return [];
        const { columns, values } = results[0];
        return values.map((row) => {
          const obj: Record<string, unknown> = {};
          for (let i = 0; i < columns.length; i++) {
            obj[columns[i]] = row[i];
          }
          return obj as T;
        });
      } finally {
        db.close();
      }
    } catch {
      return [];
    }
  }

  return [];
}
