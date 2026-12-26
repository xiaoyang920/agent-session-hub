import { contextBridge, ipcRenderer } from 'electron';
import type { AgentId } from '../shared/ir';
import type { HandoffOptions, SessionHubApi } from '../shared/types';

const api: SessionHubApi = {
  previewNativeCopy: request => ipcRenderer.invoke('hub:preview-native-copy', request),
  createNativeCopy: (request, version) => ipcRenderer.invoke('hub:create-native-copy', request, version),
  openNativeCopy: (target, id) => ipcRenderer.invoke('hub:open-native-copy', target, id),
  panelUrl: id => ipcRenderer.invoke('hub:panel-url', id),
  listAppLinks: () => ipcRenderer.invoke('hub:app-links'),
  linkApps: (cx, ag, thread) => ipcRenderer.invoke('hub:link-apps', cx, ag, thread),
  unlinkApps: id => ipcRenderer.invoke('hub:unlink-apps', id),
  linkWorkBuddy: (linkId, wbUid) => ipcRenderer.invoke('hub:link-workbuddy', linkId, wbUid),
  unlinkWorkBuddy: linkId => ipcRenderer.invoke('hub:unlink-workbuddy', linkId),
  openDesktopApp: agent => ipcRenderer.invoke('hub:open-desktop-app', agent),
  followSource: (thread, uid, enabled) => ipcRenderer.invoke('hub:follow-source', thread, uid, enabled),
  createChat: sourceUid => ipcRenderer.invoke('hub:create-chat', sourceUid),
  syncChat: (uid, offset, revision) => ipcRenderer.invoke('hub:sync-chat', uid, offset, revision),
  previewChat: (uid, agent, text, desktop, images) => ipcRenderer.invoke('hub:preview-chat', uid, agent, text, desktop, images),
  directStatus: () => ipcRenderer.invoke('hub:direct-status'),
  directModels: refresh => ipcRenderer.invoke('hub:direct-models', refresh),
  installDirect: () => ipcRenderer.invoke('hub:direct-install'),
  sendDirect: (uid, link, agent, text, offset, model, images) => ipcRenderer.invoke('hub:direct-send', uid, link, agent, text, offset, model, images),
  dismissDirect: (uid, id) => ipcRenderer.invoke('hub:direct-dismiss', uid, id),
  clearFailure: uid => ipcRenderer.invoke('hub:clear-failure', uid),
  openDirect: (uid, link, agent) => ipcRenderer.invoke('hub:direct-open', uid, link, agent),
  openDesktopChat: (uid, agent, text, images) => ipcRenderer.invoke('hub:desktop-chat', uid, agent, text, images),
  cancelDesktopChat: uid => ipcRenderer.invoke('hub:cancel-desktop-chat', uid),
  sendChat: (uid, agent, text, offset, reset, images) => ipcRenderer.invoke('hub:send-chat', uid, agent, text, offset, reset, images),
  saveAttachment: (uid, name, dataUrl) => ipcRenderer.invoke('hub:save-attachment', uid, name, dataUrl),
  pickImages: uid => ipcRenderer.invoke('hub:pick-images', uid),
  readImage: filePath => ipcRenderer.invoke('hub:read-image', filePath),
  saveConstraints: (uid, text) => ipcRenderer.invoke('hub:constraints', uid, text),
  stopChat: uid => ipcRenderer.invoke('hub:stop-chat', uid),
  getOverview: (forceRefresh = false) => ipcRenderer.invoke('hub:overview', forceRefresh),
  getSession: (uid: string) => ipcRenderer.invoke('hub:session', uid),
  syncNative: (uid: string, stamp?: string) => ipcRenderer.invoke('hub:sync-native', uid, stamp),
  searchSessions: (query: string, agent?: AgentId | 'all', workspace?: string) =>
    ipcRenderer.invoke('hub:search', query, agent, workspace),
  continueInAgent: (uid: string, options: HandoffOptions) =>
    ipcRenderer.invoke('hub:continue', uid, options),
  exportSessionIr: (uid: string) => ipcRenderer.invoke('hub:export', uid),
  copyText: (text: string) => ipcRenderer.invoke('hub:copy', text),
  revealInFolder: (filePath: string) => ipcRenderer.invoke('hub:reveal', filePath),
  openPathExternal: (target: string) => ipcRenderer.invoke('hub:open-external', target),
  launchTerminalCommand: (command: string, cwd?: string) =>
    ipcRenderer.invoke('hub:launch-terminal', command, cwd),
  readLocalFile: (rawPathOrUri: string) => ipcRenderer.invoke('hub:read-file', rawPathOrUri),
  getMcpConfigSnippet: () => ipcRenderer.invoke('hub:mcp-snippet'),
};

contextBridge.exposeInMainWorld('sessionHub', api);
