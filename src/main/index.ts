import { app, BrowserWindow, clipboard, dialog, ipcMain, shell } from 'electron';
import fs from 'fs';
import path from 'path';
import { launchInTerminal, setExternalUrlOpener } from '../core/launcher';
import { openDesktop } from '../core/desktop-chat';
import { AppDirect } from '../core/app-direct';
import { HistoryPanel } from '../core/history-panel';
import { NativeCopies } from '../core/native-copy';
import { SessionHubRegistry } from '../core/registry';
import { initSqliteFallback } from '../core/sqlite-reader';
import type { AgentId, ChatAgent, DesktopAgent } from '../shared/ir';
import type { HandoffOptions, LocalFilePreview } from '../shared/types';

let mainWindow: BrowserWindow | null = null;
const registry = new SessionHubRegistry();
const panel = new HistoryPanel(registry, path.resolve(__dirname, '../../../dist'));
async function startPanel() {
  try { await panel.start(); }
  catch (e) { console.warn('本机历史面板启动失败', (e as NodeJS.ErrnoException).code); }
}

function getMcpEntryPath(): string {
  return path.resolve(__dirname, '../mcp/server.js');
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 1020,
    minHeight: 680,
    title: 'Agent Session Hub',
    backgroundColor: '#ffffff',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    trafficLightPosition: process.platform === 'darwin' ? { x: 16, y: 16 } : undefined,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  const devUrl = process.env.VITE_DEV_SERVER_URL;
  const appEntryUrl = devUrl || `file://${path.resolve(__dirname, '../../../dist/index.html')}`;

  // Guard: never allow clicking a file:// or http:// link inside Markdown to hijack the Electron window
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (url === appEntryUrl || (devUrl && url.startsWith(devUrl))) {
      return;
    }
    event.preventDefault();
    if (/^https?:\/\//i.test(url)) {
      void shell.openExternal(url);
    }
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) {
      void shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  if (devUrl) {
    void mainWindow.loadURL(devUrl);
  } else {
    void mainWindow.loadFile(path.resolve(__dirname, '../../../dist/index.html'));
  }

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

const direct = new AppDirect(registry.paths);

async function openDirect(uid: string, linkId: string, agent: ChatAgent) {
  const link = registry.bridge.directLink(uid, linkId, agent);
  if (agent === 'codex') await shell.openExternal('codex://threads/' + link.codex.id);
  else if (!openDesktop(agent)) throw Error('请手动打开 Antigravity。');
}

// Keep importing replies even when the user navigates away or closes the window.
// Opening a native thread is reserved for explicit user actions.
const monitoring = new Set<string>();

function registerIpcHandlers(): void {
  const copies = new NativeCopies(registry);
  ipcMain.handle('hub:preview-native-copy', (_e, request) => copies.preview(request));
  ipcMain.handle('hub:create-native-copy', (_e, request, version) => copies.create(request, version));
  ipcMain.handle('hub:open-native-copy', async (_e, target, id) => {
    if (typeof id !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id)) throw Error('副本编号无效。');
    if (target === 'codex') return shell.openExternal('codex://threads/' + id);
    if (target !== 'antigravity' || !openDesktop(target)) throw Error('请手动打开 Antigravity。');
  });
  ipcMain.handle('hub:panel-url', async (_e, id: string) => {
    await startPanel();
    return panel.url(id);
  });
  ipcMain.handle('hub:app-links', () => registry.bridge.list());
  ipcMain.handle('hub:link-apps', (_e, cx: string, ag: string, thread?: string) => registry.linkApps(cx, ag, thread));
  ipcMain.handle('hub:unlink-apps', (_e, id: string) => {
    panel.revoke(id);
    const links = registry.bridge.disconnect(id);
    if (!links.length) panel.close();
    return links;
  });
  ipcMain.handle('hub:link-workbuddy', (_e, linkId: string, workbuddyUid: string) => {
    panel.revoke(linkId);
    return registry.linkWorkBuddy(linkId, workbuddyUid);
  });
  ipcMain.handle('hub:unlink-workbuddy', (_e, linkId: string) => {
    panel.revoke(linkId);
    return registry.unlinkWorkBuddy(linkId);
  });
  ipcMain.handle('hub:open-desktop-app', (_e, agent: DesktopAgent) => openDesktop(agent));
  ipcMain.handle('hub:overview', (_evt, forceRefresh: boolean) => {
    return registry.getOverview(getMcpEntryPath(), forceRefresh);
  });

  ipcMain.handle('hub:session', (_evt, uid: string) => {
    return registry.getSession(uid);
  });

  ipcMain.handle('hub:sync-native', (_evt, uid: string, stamp?: string) => {
    return registry.syncNative(uid, stamp);
  });

  ipcMain.handle('hub:search', (_evt, query: string, agent?: AgentId | 'all', workspace?: string) => {
    return registry.searchSessions(query, agent, workspace);
  });

  ipcMain.handle('hub:follow-source', (_e, thread: string, uid: string, enabled: boolean) =>
    registry.followSource(thread, uid, enabled));
  ipcMain.handle('hub:create-chat', async (_event, sourceUid?: string) => {
    const source = sourceUid ? registry.getSession(sourceUid) : undefined;
    if (sourceUid && !source) throw new Error('无法找到原会话。');
    let workspace = source?.workspacePath;
    if (!workspace || !fs.existsSync(workspace)) {
      const result = await dialog.showOpenDialog({ title: '选择统一会话的工作目录', properties: ['openDirectory'] });
      if (result.canceled || !result.filePaths.length) return null;
      workspace = result.filePaths[0];
    }
    return registry.chats.create(workspace, source ?? undefined);
  });
  ipcMain.handle('hub:sync-chat', (_e, uid: string, offset: number, revision?: number) => registry.chats.sync(uid, offset, revision));
  ipcMain.handle('hub:preview-chat', (_e, uid: string, agent: DesktopAgent, text: string, desktop?: boolean, images?: string[]) =>
    registry.chats.preview(uid, agent, text, desktop, images));
  ipcMain.handle('hub:direct-status', () => direct.status());
  ipcMain.handle('hub:direct-models', (_e, refresh) => direct.models(refresh === true));
  ipcMain.handle('hub:direct-install', () => {
    direct.install();
    openDesktop('antigravity');
  });
  ipcMain.handle('hub:direct-open', (_e, uid: string, id: string, agent: ChatAgent) => openDirect(uid, id, agent));
  ipcMain.handle('hub:direct-dismiss', (_e, uid: string, id: string) => registry.chats.dismissDirect(uid, id));
  ipcMain.handle('hub:clear-failure', (_e, uid: string) => registry.chats.clearFailure(uid));
  ipcMain.handle('hub:direct-send', (_e, uid: string, id: string, agent: ChatAgent, text: string, offset: number, model?: string, images?: string[]) => {
    const link = registry.bridge.directLink(uid, id, agent);
    const status = direct.status();
    if (agent === 'antigravity' && !status.online) throw Error('请在 Antigravity 的 Automations 启用 Session Hub Direct。未发送。');
    if (agent === 'antigravity' && model !== undefined && !status.modelSelection)
      throw Error('请更新并重新启用 Session Hub Direct 后再指定模型。未发送。');
    if (agent === 'codex' && !status.codex) throw Error('未找到支持 queue 的 Codex。未发送。');
    const result = registry.chats.sendDirect(link, agent, text, offset, direct.dispatch, model, images);
    monitoring.add(uid);
    return result;
  });
  ipcMain.handle('hub:desktop-chat', (_e, uid: string, agent: DesktopAgent, text: string, images?: string[]) => {
    const message = registry.chats.prepareDesktop(uid, agent, text, images);
    clipboard.writeText(message);
    return openDesktop(agent);
  });
  ipcMain.handle('hub:cancel-desktop-chat', (_e, uid: string) => registry.chats.cancelDesktop(uid));
  ipcMain.handle('hub:send-chat', (_e, uid: string, agent: ChatAgent, text: string, offset: number, reset?: boolean, images?: string[]) =>
    registry.chats.send(uid, agent, text, offset, reset, images));
  ipcMain.handle('hub:save-attachment', (_e, uid: string, name: string, dataUrl: string) =>
    registry.chats.saveAttachment(uid, name, dataUrl));
  ipcMain.handle('hub:pick-images', async (_e, uid: string) => {
    const result = await dialog.showOpenDialog({
      title: '选择要发送的图片',
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif'] }],
    });
    if (result.canceled || !result.filePaths.length) return [];
    return result.filePaths.slice(0, 6).map(file => registry.chats.importAttachmentFile(uid, file));
  });
  ipcMain.handle('hub:read-image', (_e, rawPath: string): string | null => {
    if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0')) return null;
    try {
      const resolved = fs.realpathSync(normalizeLocalFilePath(rawPath));
      const allowedRoots = [
        path.join(registry.paths.hubDataDir, 'threads'),
        registry.paths.antigravityBrainDir,
        path.join(registry.paths.workbuddyDir, 'blobs'),
      ].filter(r => fs.existsSync(r)).map(r => fs.realpathSync(r));
      if (!allowedRoots.some(root => resolved.startsWith(root.endsWith(path.sep) ? root : root + path.sep))) {
        return null;
      }
      const ext = path.extname(resolved).toLowerCase();
      const mimeMap: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' };
      const mime = mimeMap[ext];
      if (!mime) return null;
      const stat = fs.statSync(resolved);
      if (!stat.isFile() || stat.size > 15 * 1024 * 1024) return null;
      return `data:${mime};base64,${fs.readFileSync(resolved).toString('base64')}`;
    } catch {
      return null;
    }
  });
  ipcMain.handle('hub:constraints', (_e, uid: string, text: string) => registry.chats.saveConstraints(uid, text));
  ipcMain.handle('hub:stop-chat', (_e, uid: string) => registry.chats.stop(uid));

  ipcMain.handle('hub:continue', (_evt, uid: string, options: HandoffOptions) => {
    const result = registry.continueInAgent(uid, options);
    // For Antigravity Desktop with long handoff packets, place the clean 3-line file-pointer
    // instruction on the clipboard so pasting is instant (full text remains 1-click away in toast).
    const useShortClip =
      (result.targetAgent === 'antigravity' || result.targetAgent === 'workbuddy') &&
      Boolean(result.shortPrompt) &&
      result.handoffPrompt.length > 4000;
    const clipText = useShortClip ? result.shortPrompt! : result.handoffPrompt;
    if (clipText) {
      clipboard.writeText(clipText);
    }
    return result;
  });

  ipcMain.handle('hub:export', (_evt, uid: string) => {
    const exported = registry.exportSession(uid);
    return { irPath: exported.irPath, markdownPath: exported.markdownPath };
  });

  ipcMain.handle('hub:copy', (_evt, text: string) => {
    clipboard.writeText(text);
    return true;
  });

  ipcMain.handle('hub:reveal', (_evt, filePath: string) => {
    const resolved = normalizeLocalFilePath(filePath);
    shell.showItemInFolder(resolved);
  });

  ipcMain.handle('hub:open-external', async (_evt, target: string) => {
    if (/^(https?|antigravity):\/\//i.test(target)) {
      await shell.openExternal(target);
    } else {
      await shell.openPath(normalizeLocalFilePath(target));
    }
  });

  ipcMain.handle('hub:launch-terminal', (_evt, command: string, cwd?: string) => {
    return launchInTerminal(command, cwd, registry.paths.hubDataDir);
  });

  ipcMain.handle('hub:read-file', (_evt, rawPathOrUri: string): LocalFilePreview | null => {
    const filePath = normalizeLocalFilePath(rawPathOrUri);
    if (!filePath || !fs.existsSync(filePath)) return null;
    try {
      const stat = fs.statSync(filePath);
      if (!stat.isFile()) return null;
      const MAX_BYTES = 512 * 1024;
      const truncated = stat.size > MAX_BYTES;
      let content: string;
      if (truncated) {
        const fd = fs.openSync(filePath, 'r');
        try {
          const buf = Buffer.alloc(MAX_BYTES);
          const n = fs.readSync(fd, buf, 0, MAX_BYTES, 0);
          content = buf.toString('utf-8', 0, n);
        } finally {
          fs.closeSync(fd);
        }
      } else {
        content = fs.readFileSync(filePath, 'utf-8');
      }
      const ext = path.extname(filePath).toLowerCase();
      return {
        path: filePath,
        fileName: path.basename(filePath),
        isMarkdown: ext === '.md' || ext === '.markdown' || ext === '.mdx',
        content,
        truncated,
      };
    } catch {
      return null;
    }
  });

  ipcMain.handle('hub:mcp-snippet', () => {
    const entry = getMcpEntryPath();
    return JSON.stringify(
      {
        mcpServers: {
          'agent-session-hub': {
            command: 'node',
            args: [entry],
          },
        },
      },
      null,
      2
    );
  });
}

function normalizeLocalFilePath(raw: string): string {
  let cleaned = (raw || '').trim();
  // Strip line anchor (#L10-L20) or query params
  cleaned = cleaned.replace(/#.*$/, '').replace(/\?.*$/, '');
  if (/^file:\/\//i.test(cleaned)) {
    cleaned = decodeURIComponent(cleaned.replace(/^file:\/\//i, ''));
    // Windows file:///C:/foo -> C:/foo
    if (/^\/[A-Za-z]:\//.test(cleaned)) {
      cleaned = cleaned.slice(1);
    }
  }
  return cleaned;
}

app.whenReady().then(async () => {
  setExternalUrlOpener((url) => {
    void shell.openExternal(url);
  });
  await initSqliteFallback();
  try { registry.bridge.upgradeHooks(); }
  catch { console.warn('本地钩子更新失败，请检查 Hub 数据目录的访问权限。'); }
  if (registry.bridge.list().length) await startPanel();
  for (const link of registry.bridge.list()) {
    try { if (registry.chats.activeDirect(link.thread)) monitoring.add(link.thread); }
    catch { /* A damaged thread must not block startup. */ }
  }
  const watch = setInterval(() => {
    for (const uid of monitoring) {
      try {
        registry.chats.sync(uid, 0);
        if (!registry.chats.activeDirect(uid)) monitoring.delete(uid);
      } catch { monitoring.delete(uid); }
    }
  }, 2000);
  app.once('before-quit', () => clearInterval(watch));
  registerIpcHandlers();
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on('before-quit', () => { panel.close(); registry.chats.shutdown(); });

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
