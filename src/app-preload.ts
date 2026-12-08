import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';

// One preload for every REMED window. The main process re-checks the sender's
// origin on each call, so exposing an API here grants nothing by itself.

async function invoke<T>(channel: string, ...args: unknown[]): Promise<T> {
  try {
    return await ipcRenderer.invoke(channel, ...args);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(message.replace(/^Error invoking remote method '[^']+': (Error: )?/, ''));
  }
}

const info = ipcRenderer.sendSync('remed:desktop-info') as { flavor: 'server' | 'client'; version: string; platform: string };

if (location.protocol === 'file:') {
  contextBridge.exposeInMainWorld('remedConnect', {
    info,
    getState: () => invoke('connect:state'),
    startScan: () => ipcRenderer.send('connect:scan'),
    connect: (target: { address?: string; origin?: string }) => invoke('connect:connect', target),
    retry: () => ipcRenderer.send('connect:retry'),
    openRadar: () => ipcRenderer.send('connect:open-radar'),
    onEvent: (callback: (event: unknown) => void) => {
      const listener = (_event: IpcRendererEvent, payload: unknown) => callback(payload);
      ipcRenderer.on('connect:event', listener);
      return () => ipcRenderer.removeListener('connect:event', listener);
    },
  });
} else {
  contextBridge.exposeInMainWorld('electronPrinter', {
    version: 2,
    print: (options: Record<string, unknown>) => invoke('remed:print', options),
    printHtml: (payload: { printerName?: string | null; html: string; options?: Record<string, unknown> }) => invoke('remed:print-html', payload),
    getPrinters: () => invoke('remed:get-printers'),
  });
  contextBridge.exposeInMainWorld('remedDesktop', {
    ...info,
    changeServer: info.flavor === 'client' ? () => ipcRenderer.send('connect:open-radar') : undefined,
  });
}
