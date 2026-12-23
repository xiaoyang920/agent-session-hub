import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { setTimeout as wait } from 'node:timers/promises';
import { chatExecutable } from './chat-runner';
import { component, ttl, validId } from './app-sidecar';
import { writePrivate } from './native-hook';
import { findExecutable, type PlatformPaths } from './paths';
import type { AppDelivery, DirectStatus } from '../shared/types';

export type AppTransport = (d: AppDelivery) => Promise<'accepted' | 'unknown' | 'rejected'>;

export class AppDirect {
  private readonly folder: string;
  private readonly inbox: string;

  constructor(paths: PlatformPaths, private codex = () => chatExecutable('codex')) {
    this.folder = path.join(paths.home, '.gemini/config/sidecars', component);
    this.inbox = path.join(paths.hubDataDir, 'bridge/direct');
  }

  status(): DirectStatus {
    let online = false;
    try {
      const f = path.join(this.inbox, 'online');
      const pid = Number(fs.readFileSync(f, 'utf8'));
      if (Number.isSafeInteger(pid) && pid > 1 && Date.now() - fs.statSync(f).mtimeMs < 9500) {
        process.kill(pid, 0);
        online = true;
      }
    } catch { /* not running */ }
    return { installed: fs.existsSync(path.join(this.folder, 'sidecar.json')), online,
      codex: !!this.codex() };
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
    writePrivate(config, JSON.stringify({
      command: node, args: ['hub-direct.cjs'], restart_policy: 'always',
      display_name: 'Session Hub Direct',
      description: '接收本机 Hub 的发送请求，仅向当前配对的 Antigravity 会话投递用户消息。',
    }, null, 2));
  }

  dispatch: AppTransport = async d => {
    if (!validId.test(d.target) || !validId.test(d.id) || !validId.test(d.linkId)) throw Error('目标会话编号无效。');
    if (d.agent === 'codex') {
      const bin = this.codex();
      if (!bin) return 'rejected';
      return new Promise(resolve => {
        // A queue acknowledgement is not a reply. The desktop thread must consume it.
        execFile(bin, ['queue', '--thread', d.target, '--message=' + d.prompt],
          { timeout: 15000, windowsHide: true }, (err) => {
            if (err && ['ENOENT', 'EACCES', 'E2BIG'].includes(String(err.code))) return resolve('rejected');
            resolve(!err ? 'accepted' : 'unknown');
          });
      });
    }
    if (!this.status().online) return 'rejected';
    const base = path.join(this.inbox, d.id);
    const request = base + '.request';
    const result = base + '.result';
    writePrivate(request, d.linkId);
    // No replay on startup. The worker claims a ticket with an atomic rename.
    for (let i = 0; i < 150; i++) {
      await wait(200);
      if (fs.existsSync(result)) {
        const state = fs.readFileSync(result, 'utf8');
        fs.rmSync(result, { force: true });
        return state === 'accepted' || state === 'rejected' ? state : 'unknown';
      }
      if (Date.now() - d.created > ttl) {
        try { fs.unlinkSync(request); return 'rejected'; }
        catch { /* May already be in agentapi. */ }
      }
    }
    return 'unknown';
  };
}
