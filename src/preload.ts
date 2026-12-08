import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('remedProgress', {
  onUpdate: (callback: (data: { percentage: number; message?: string }) => void) => {
    ipcRenderer.on('update-progress', (_event, data) => callback(data));
  },
});
