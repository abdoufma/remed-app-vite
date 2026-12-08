import {
  app,
  BrowserWindow,
  ipcMain,
  shell,
  systemPreferences,
  type IpcMainInvokeEvent,
  type Session,
  type WebContents,
  type WebContentsPrintOptions,
} from 'electron';
import { join } from 'node:path';
import { toElectronPrintOptions, type PrintHtmlOptions } from './printOptions';

declare const __REMED_FLAVOR__: string;
export const flavor: 'server' | 'client' = __REMED_FLAVOR__ === 'client' ? 'client' : 'server';

export const resourceRoot = () => (app.isPackaged ? process.resourcesPath : app.getAppPath());
export const appPreloadPath = () => join(__dirname, 'app-preload.js');

type TaskPrintOptions = {
  task?: string;
  title?: string;
  documentName?: string;
  printerName?: string;
  deviceName?: string;
  silent?: boolean;
  copies?: number;
  landscape?: boolean;
};

function printContents(contents: WebContents, options: WebContentsPrintOptions) {
  return new Promise<void>((resolve, reject) => {
    contents.print(options, (success, failureReason) => {
      if (success) resolve();
      else reject(new Error(failureReason === 'cancelled' ? 'Impression annulée.' : `L’impression a échoué${failureReason ? ` (${failureReason})` : ''}.`));
    });
  });
}

let printQueue: Promise<unknown> = Promise.resolve();
function enqueue<T>(job: () => Promise<T>): Promise<T> {
  const next = printQueue.then(job, job);
  printQueue = next.catch(() => undefined);
  return next;
}

async function assertPrinterExists(contents: WebContents, printerName: string) {
  const printers = await contents.getPrintersAsync();
  if (!printers.some(printer => printer.name === printerName)) {
    throw new Error(`L’imprimante « ${printerName} » n’est pas disponible sur ce poste. Vérifiez la configuration des imprimantes.`);
  }
}

/** Renders serialized HTML in a hidden window and prints it on the named printer. */
export async function printHtml(printerName: string | null | undefined, html: string, options: PrintHtmlOptions = {}) {
  const window = new BrowserWindow({
    show: false,
    width: 900,
    height: 1200,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  try {
    if (printerName) await assertPrinterExists(window.webContents, printerName);
    await window.loadURL('about:blank');
    await window.webContents.executeJavaScript(`document.open(); document.write(${JSON.stringify(html)}); document.close(); void 0;`);
    await window.webContents.executeJavaScript(`new Promise(resolve => {
      const timeout = setTimeout(resolve, 15000);
      const images = () => Promise.all(Array.from(document.images).map(image => image.complete ? null : new Promise(done => { image.onload = image.onerror = done; })));
      const ready = () => Promise.all([document.fonts ? document.fonts.ready : null, images()]).then(() => { clearTimeout(timeout); resolve(); });
      if (document.readyState === 'complete') ready(); else addEventListener('load', ready, { once: true });
    })`);
    await printContents(window.webContents, toElectronPrintOptions(printerName, options));
  } finally {
    window.destroy();
  }
}

function senderOrigin(event: IpcMainInvokeEvent) {
  return event.senderFrame?.origin || '';
}

/**
 * Exposes printing to the REMED page. isTrustedOrigin decides which page may use it:
 * the local server on REMED Serveur, the connected server on REMED Client.
 */
export function installNativeBridge(isTrustedOrigin: (origin: string) => boolean) {
  const guard = (event: IpcMainInvokeEvent) => {
    if (!isTrustedOrigin(senderOrigin(event))) throw new Error('Impression refusée pour cette page.');
  };
  ipcMain.handle('remed:print', (event, raw: TaskPrintOptions = {}) => {
    guard(event);
    const printerName = raw.printerName || raw.deviceName || null;
    const options = toElectronPrintOptions(printerName, { copies: raw.copies });
    if (raw.silent === false) options.silent = false;
    if (typeof raw.landscape === 'boolean') options.landscape = raw.landscape;
    return enqueue(async () => {
      if (printerName) await assertPrinterExists(event.sender, printerName);
      await printContents(event.sender, options);
    });
  });
  ipcMain.handle('remed:print-html', (event, payload: { printerName?: string | null; html: string; options?: PrintHtmlOptions }) => {
    guard(event);
    if (typeof payload?.html !== 'string' || !payload.html) throw new Error('Document à imprimer vide.');
    return enqueue(() => printHtml(payload.printerName, payload.html, payload.options));
  });
  ipcMain.handle('remed:get-printers', async event => {
    guard(event);
    const printers = await event.sender.getPrintersAsync();
    return printers.map(printer => ({
      name: printer.name,
      displayName: printer.displayName || printer.name,
      description: printer.description || '',
      isDefault: Boolean((printer as { isDefault?: boolean }).isDefault),
    }));
  });
  ipcMain.on('remed:desktop-info', event => {
    event.returnValue = { flavor, version: app.getVersion(), platform: process.platform };
  });
}

const ALLOWED_PERMISSIONS = new Set(['media', 'clipboard-read', 'clipboard-sanitized-write', 'fullscreen', 'notifications', 'speaker-selection']);

function originOf(url: string | undefined) {
  try {
    return url ? new URL(url).origin : '';
  } catch {
    return '';
  }
}

async function ensureSystemMediaAccess(mediaTypes: string[] = []) {
  if (process.platform !== 'darwin') return true;
  const kinds: ('microphone' | 'camera')[] = [];
  if (mediaTypes.includes('audio')) kinds.push('microphone');
  if (mediaTypes.includes('video')) kinds.push('camera');
  for (const kind of kinds) {
    if (systemPreferences.getMediaAccessStatus(kind) === 'granted') continue;
    if (!(await systemPreferences.askForMediaAccess(kind))) return false;
  }
  return true;
}

/** Grants microphone, camera and clipboard to the REMED page only; every other origin is refused. */
export function configurePermissions(session: Session, isTrustedOrigin: (origin: string) => boolean) {
  session.setPermissionRequestHandler((contents, permission, callback, details) => {
    const origin = originOf(details.requestingUrl) || originOf(contents.getURL());
    if (!isTrustedOrigin(origin) || !ALLOWED_PERMISSIONS.has(permission)) return callback(false);
    if (permission !== 'media') return callback(true);
    const mediaTypes = (details as { mediaTypes?: string[] }).mediaTypes || [];
    void ensureSystemMediaAccess(mediaTypes).then(callback, () => callback(false));
  });
  session.setPermissionCheckHandler((_contents, permission, requestingOrigin) =>
    ALLOWED_PERMISSIONS.has(permission) && isTrustedOrigin(originOf(requestingOrigin)));
}

/**
 * Keeps the window on REMED: same-origin popups (print previews, documents) open in
 * Electron with the bridge, everything else opens in the system browser.
 */
export function guardNavigation(contents: WebContents, isAllowedUrl: (url: string) => boolean) {
  contents.setWindowOpenHandler(({ url }) => {
    if (url === 'about:blank' || url.startsWith('blob:') || isAllowedUrl(url)) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          autoHideMenuBar: true,
          webPreferences: { preload: appPreloadPath(), sandbox: true, contextIsolation: true, nodeIntegration: false },
        },
      };
    }
    if (/^(https?|mailto|tel):/i.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  contents.on('did-create-window', child => guardNavigation(child.webContents, isAllowedUrl));
  contents.on('will-navigate', (event, url) => {
    // Google sign-in redirects through accounts.google.com and back to REMED.
    if (isAllowedUrl(url) || /^https:\/\/accounts\.google\.com\//.test(url)) return;
    event.preventDefault();
    if (/^(https?|mailto|tel):/i.test(url)) void shell.openExternal(url);
  });
}
