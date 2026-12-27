import { contextBridge, ipcRenderer } from 'electron'
import type { ChatStreamEvent, NoraBridgeAPI } from '../shared/types'

const noraApi: NoraBridgeAPI = {
  listConversations: () => ipcRenderer.invoke('nora:listConversations'),
  createConversation: (title) => ipcRenderer.invoke('nora:createConversation', title),
  deleteConversation: (id) => ipcRenderer.invoke('nora:deleteConversation', id),
  listMessages: (conversationId, limit) => ipcRenderer.invoke('nora:listMessages', conversationId, limit),
  startChatStream: (conversationId, content) =>
    ipcRenderer.invoke('nora:startChatStream', conversationId, content),
  onChatStreamEvent: (cb) => {
    const listener = (_event: Electron.IpcRendererEvent, data: ChatStreamEvent) => cb(data)
    ipcRenderer.on('nora:chatStreamEvent', listener)
    return () => ipcRenderer.removeListener('nora:chatStreamEvent', listener)
  },

  listMemories: (params) => ipcRenderer.invoke('nora:listMemories', params),
  createMemory: (payload) => ipcRenderer.invoke('nora:createMemory', payload),
  updateMemory: (id, patch) => ipcRenderer.invoke('nora:updateMemory', id, patch),
  deleteMemory: (id) => ipcRenderer.invoke('nora:deleteMemory', id),
  getProfile: () => ipcRenderer.invoke('nora:getProfile'),
  saveManualProfile: (payload) => ipcRenderer.invoke('nora:saveManualProfile', payload),
  consolidateProfile: () => ipcRenderer.invoke('nora:consolidateProfile'),

  listLoops: (statusFilter) => ipcRenderer.invoke('nora:listLoops', statusFilter),
  createLoop: (payload) => ipcRenderer.invoke('nora:createLoop', payload),
  updateLoop: (id, patch) => ipcRenderer.invoke('nora:updateLoop', id, patch),
  deleteLoop: (id) => ipcRenderer.invoke('nora:deleteLoop', id),

  listSignals: (source, limit) => ipcRenderer.invoke('nora:listSignals', source, limit),
  syncSourcesNow: (source) => ipcRenderer.invoke('nora:syncSourcesNow', source),
  pickLocalGitFolders: () => ipcRenderer.invoke('nora:pickLocalGitFolders'),
  connectGoogleOAuth: () => ipcRenderer.invoke('nora:connectGoogleOAuth'),
  disconnectGoogleOAuth: () => ipcRenderer.invoke('nora:disconnectGoogleOAuth'),

  getSettings: () => ipcRenderer.invoke('nora:getSettings'),
  updateSettings: (updates, clearSecrets) =>
    ipcRenderer.invoke('nora:updateSettings', updates, clearSecrets),
  testLLM: () => ipcRenderer.invoke('nora:testLLM'),
  getSystemStatus: () => ipcRenderer.invoke('nora:getSystemStatus'),
  runJobNow: (jobName, force) => ipcRenderer.invoke('nora:runJobNow', jobName, force),

  openMainWindow: (targetTab) => ipcRenderer.invoke('nora:openMainWindow', targetTab),
  hideQuickWindow: () => ipcRenderer.invoke('nora:hideQuickWindow'),
  onNavigateTab: (cb) => {
    const listener = (_event: Electron.IpcRendererEvent, tab: string) => cb(tab)
    ipcRenderer.on('nora:navigateTab', listener)
    return () => ipcRenderer.removeListener('nora:navigateTab', listener)
  },
  onDataUpdated: (cb) => {
    const listener = () => cb()
    ipcRenderer.on('nora:dataUpdated', listener)
    return () => ipcRenderer.removeListener('nora:dataUpdated', listener)
  },
}

contextBridge.exposeInMainWorld('nora', noraApi)
