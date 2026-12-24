// Installed as a standalone Node entry point. Only Antigravity supplies agentapi.
// The inbox contains one-use identifiers, never executable commands or prompts.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import type { Link } from './native-hook';
import type { AppDelivery } from '../shared/types';

export const component = 'agent-session-hub-direct';
export const ttl = 12000;
export const modelProtocol = 'models-v1';
// Only apply this to native error fields, never ordinary chat or tool output.
export function quotaError(error: unknown) {
  const e = error as { message?: unknown; code?: unknown; codex_error_info?: unknown; status?: unknown };
  const text = typeof error === 'string' ? error : [e?.message, e?.code, e?.codex_error_info, e?.status].filter(v => typeof v === 'string').join(' ');
  return /usage[_ -]limit[_ -]exceeded|hit (?:your|the) usage limit|quota.{0,40}(?:exhausted|exceeded|reached|depleted)|(?:insufficient|exhausted|out of) quota|resource_exhausted|额度.{0,6}(?:用尽|耗尽|不足|用完)|超出.{0,6}配额/i.test(text);
}
export function validModel(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(value);
}
export const validId = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;

export function readDelivery(hub: string, linkId: string, nonce: string) {
  if (!validId.test(linkId) || !validId.test(nonce)) throw Error('无效的投递编号');
  const read = (name: string) => JSON.parse(fs.readFileSync(path.join(hub, name), 'utf8'));
  const links: Link[] = read('bridge/links.json');
  const link = links.find(l => l.id === linkId);
  if (!link || !link.thread.startsWith('shared:') || !validId.test(link.thread.slice(7))) throw Error('未配对');
  const t = read('threads/' + link.thread.slice(7) + '/thread.json');
  const d: AppDelivery = t.direct;
  const age = Date.now() - d?.created;
  if (!d || d.id !== nonce || d.linkId !== linkId || d.agent !== 'antigravity' ||
      (d.model !== undefined && !validModel(d.model)) ||
      d.target !== link.antigravity.id || !validId.test(d.target) || d.state !== 'sending' ||
      !Number.isFinite(age) || age < 0 || age > ttl || t.summary.uid !== link.thread ||
      fs.realpathSync(t.summary.workspacePath) !== link.workspace ||
      typeof d.prompt !== 'string' || !d.prompt.trim() || d.prompt.includes('\0') ||
      Buffer.byteLength(d.prompt) > 96000) throw Error('会话或投递已变化');
  return d;
}

export function startSidecar(home: string) {
  const hub = path.join(home, '.agent-session-hub');
  const inbox = path.join(hub, 'bridge', 'direct');
  fs.mkdirSync(inbox, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(inbox).isDirectory()) throw Error('直连目录异常');
  const heartbeat = () => fs.writeFileSync(path.join(inbox, 'online'), process.pid + ':' + modelProtocol, { mode: 0o600 });
  function poll() {
    for (const name of fs.readdirSync(inbox)) {
      // Legacy workers only claim .request and would silently ignore a model.
      const [id, kind, extra] = name.split('.');
      if (extra !== undefined || !validId.test(id) || (kind !== 'request' && kind !== modelProtocol)) continue;
      const base = path.join(inbox, id);
      try { fs.renameSync(path.join(inbox, name), base + '.claimed'); }
      catch { continue; } // A timeout or another instance has already claimed it.
      function finish(status: string) {
        try {
          fs.writeFileSync(base + '.result', status, { mode: 0o600, flag: 'wx' });
          setTimeout(() => fs.rmSync(base + '.result', { force: true }), 60000).unref();
        } catch { /* Hub will show unknown delivery, never resend. */ }
      }
      try {
        const linkId = fs.readFileSync(base + '.claimed', 'utf8');
        const d = readDelivery(hub, linkId, id);
        if ((kind === modelProtocol) !== !!d.model) throw Error('投递协议与模型选择不匹配');
        const args = ['send-message', '--as-user', ...(d.model ? ['--model=' + d.model] : []), d.target, d.prompt];
        execFile('agentapi', args,
          { timeout: 15000, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
            if (err && quotaError(stderr)) return finish('quota');
            try {
              const error = JSON.parse(stdout).error;
              if (quotaError(error)) return finish('quota');
              finish(err || error ? 'unknown' : 'accepted');
            } catch { finish('unknown'); }
          });
      } catch { finish('rejected'); }
      finally { fs.rmSync(base + '.claimed', { force: true }); }
    }
  }
  heartbeat();
  setInterval(heartbeat, 3000);
  setInterval(poll, 500);
}

if (require.main === module) startSidecar(os.homedir());
