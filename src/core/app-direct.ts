import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { setTimeout as wait } from 'node:timers/promises';
import { chatExecutable } from './chat-runner';
import { component, modelProtocol, quotaError, ttl, validId, validModel } from './app-sidecar';
import { writePrivate } from './native-hook';
import { findExecutable, type PlatformPaths } from './paths';
import type { AppDelivery, DirectModel, DirectStatus } from '../shared/types';

export function parseModels(stdout: string): DirectModel[] {
  const models = new Map<string, DirectModel>();
  for (const line of stdout.split(/\r?\n/)) {
    const [id, label] = line.trim().split('\t');
    if (validModel(id) && label?.trim() && label.length <= 120 && !/[\x00-\x1f]/.test(label))
      models.set(id, { id, label: label.trim() });
  }
  return [...models.values()];
}

export type AppTransport = (d: AppDelivery) => Promise<'accepted' | 'unknown' | 'rejected' | 'quota'>;

export class AppDirect {
  private readonly folder: string;
  private readonly inbox: string;
  private catalog?: { expires: number; models: DirectModel[] };
  private loading?: Promise<DirectModel[]>;

  constructor(paths: PlatformPaths, private codex = () => chatExecutable('codex')) {
    this.folder = path.join(paths.home, '.gemini/config/sidecars', component);
    this.inbox = path.join(paths.hubDataDir, 'bridge/direct');
  }

  // Discovery only. User input and session IDs never go to agy.
  async models(refresh = false): Promise<DirectModel[]> {
    if (this.loading) return this.loading;
    if (!refresh && this.catalog && this.catalog.expires > Date.now()) return this.catalog.models;
    const bin = chatExecutable('antigravity');
    if (!bin) return [];
    this.loading = new Promise<DirectModel[]>(resolve => {
      execFile(bin, ['models'], { timeout: 20000, maxBuffer: 256 * 1024, windowsHide: true }, (err, stdout) => {
        const models = err ? [] : parseModels(stdout);
        if (models.length) this.catalog = { expires: Date.now() + 300000, models };
        resolve(models);
      });
    }).finally(() => { this.loading = undefined; });
    return this.loading;
  }

  status(): DirectStatus {
    let online = false;
    let modelSelection = false;
    try {
      const f = path.join(this.inbox, 'online');
      const [pidText, protocol] = fs.readFileSync(f, 'utf8').trim().split(':');
      const pid = Number(pidText);
      if (Number.isSafeInteger(pid) && pid > 1 && Date.now() - fs.statSync(f).mtimeMs < 9500) {
        process.kill(pid, 0);
        online = true;
        modelSelection = protocol === modelProtocol;
      }
    } catch { /* not running */ }
    return { installed: fs.existsSync(path.join(this.folder, 'sidecar.json')), online,
      codex: !!this.codex(), modelSelection };
  }

  // Installation never opts the user into running a background process.
  install() {
    const node = findExecutable(['node']);
    if (!node) throw Error('未找到 Node.js，无法安装 Antigravity 直连组件。');
    const config = path.join(this.folder, 'sidecar.json');
    const script = path.join(this.folder, 'hub-direct.cjs');
    fs.mkdirSync(this.folder, { recursive: true, mode: 0o700 });
    if (!fs.lstatSync(this.folder).isDirectory() ||
        (fs.readdirSync(this.folder).length && !fs.existsSync(path.join(this.folder, '.owned-by-hub'))))
      throw Error('直连组件目录已被占用，未覆盖。');
    writePrivate(path.join(this.folder, '.owned-by-hub'), '1');
    writePrivate(script, fs.readFileSync(path.join(__dirname, 'app-sidecar.js'), 'utf8'));
    // Preserve Antigravity's projectId and the user's existing configuration on upgrade.
    if (fs.existsSync(config)) return;
    writePrivate(config, JSON.stringify({
      command: node, args: ['hub-direct.cjs'], restart_policy: 'always',
      display_name: 'Session Hub Direct',
      description: '接收本机 Hub 的发送请求，仅向当前配对的 Antigravity 会话投递用户消息。',
    }, null, 2));
  }

  dispatch: AppTransport = async d => {
    if (!validId.test(d.target) || !validId.test(d.id) || !validId.test(d.linkId)) throw Error('目标会话编号无效。');
    if (d.model !== undefined && (d.agent !== 'antigravity' || !validModel(d.model))) return 'rejected';
    if (d.agent === 'codex') {
      const bin = this.codex();
      if (!bin) return 'rejected';
      return new Promise(resolve => {
        // A queue acknowledgement is not a reply. The desktop thread must consume it.
        execFile(bin, ['queue', '--thread', d.target, '--message=' + d.prompt],
          { timeout: 15000, windowsHide: true }, (err, _stdout, stderr) => {
            if (err && ['ENOENT', 'EACCES', 'E2BIG'].includes(String(err.code))) return resolve('rejected');
            if (err && quotaError(stderr)) return resolve('quota');
            resolve(!err ? 'accepted' : 'unknown');
          });
      });
    }
    const status = this.status();
    if (!status.online || (d.model && !status.modelSelection)) return 'rejected';
    const base = path.join(this.inbox, d.id);
    const request = base + '.' + (d.model ? modelProtocol : 'request');
    const result = base + '.result';
    writePrivate(request, d.linkId);
    // No replay on startup. The worker claims a ticket with an atomic rename.
    for (let i = 0; i < 150; i++) {
      await wait(200);
      if (fs.existsSync(result)) {
        const state = fs.readFileSync(result, 'utf8');
        fs.rmSync(result, { force: true });
        return state === 'accepted' || state === 'rejected' || state === 'quota' ? state : 'unknown';
      }
      if (Date.now() - d.created > ttl) {
        try { fs.unlinkSync(request); return 'rejected'; }
        catch { /* May already be in agentapi. */ }
      }
    }
    return 'unknown';
  };
}
