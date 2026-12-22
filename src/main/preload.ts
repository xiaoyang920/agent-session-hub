import { contextBridge, ipcRenderer } from 'electron';
import type { AgentId } from '../shared/ir';
import type { HandoffOptions, SessionHubApi } from '../shared/types';

const api: SessionHubApi = {
  previewNativeCopy: request => ipcRenderer.invoke('hub:preview-native-copy', request),
  createNativeCopy: (request, version) => ipcRenderer.invoke('hub:create-native-copy', request, version),
  openNativeCopy: (target, id) => ipcRenderer.invoke('hub:open-native-copy', target, id),
  panelUrl: id => ipcRenderer.invoke('hub:panel-url', id),
  setNativeSync: (id, enabled) => ipcRenderer.invoke('hub:native-sync', id, enabled),
  listAppLinks: () => ipcRenderer.invoke('hub:app-links'),
  linkApps: (cx, ag, thread) => ipcRenderer.invoke('hub:link-apps', cx, ag, thread),
  unlinkApps: id => ipcRenderer.invoke('hub:unlink-apps', id),
  createChat: sourceUid => ipcRenderer.invoke('hub:create-chat', sourceUid),
  syncChat: (uid, offset) => ipcRenderer.invoke('hub:sync-chat', uid, offset),
  previewChat: (uid, agent, text, desktop) => ipcRenderer.invoke('hub:preview-chat', uid, agent, text, desktop),
  openDesktopChat: (uid, agent, text) => ipcRenderer.invoke('hub:desktop-chat', uid, agent, text),
  cancelDesktopChat: uid => ipcRenderer.invoke('hub:cancel-desktop-chat', uid),
  sendChat: (uid, agent, text, offset, reset) => ipcRenderer.invoke('hub:send-chat', uid, agent, text, offset, reset),
  stopChat: uid => ipcRenderer.invoke('hub:stop-chat', uid),
  getOverview: (forceRefresh = false) => ipcRenderer.invoke('hub:overview', forceRefresh),
  getSession: (uid: string) => ipcRenderer.invoke('hub:session', uid),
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
