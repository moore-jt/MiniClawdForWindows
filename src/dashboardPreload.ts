import { contextBridge, ipcRenderer } from 'electron';

// The dashboard bubble's view of the app: read data, flip plugin/skill switches, resize or close itself.
contextBridge.exposeInMainWorld('dash', {
  get: (): Promise<unknown> => ipcRenderer.invoke('dashboard:get'),
  onUpdate: (cb: (data: unknown) => void) => ipcRenderer.on('dashboard:update', (_e, d) => cb(d)),
  onSelect: (cb: (id: string) => void) => ipcRenderer.on('dashboard:select', (_e, id) => cb(id)),
  fit: (height: number) => ipcRenderer.send('dashboard:fit', height),
  close: () => ipcRenderer.send('dashboard:close'),
  toggle: (request: unknown): Promise<string | null> => ipcRenderer.invoke('dashboard:toggle', request),
});
