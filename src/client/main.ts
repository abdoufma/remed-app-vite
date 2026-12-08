import './paths';
import { app, BrowserWindow, Menu, WebContentsView, ipcMain, session, type IpcMainEvent, type IpcMainInvokeEvent, type MenuItemConstructorOptions } from 'electron';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import started from 'electron-squirrel-startup';
import { updateElectronApp } from 'update-electron-app';
import { needsSecureOriginException, parseServerAddress, probeServer, type ServerInfo } from '../shared/identity';
import { serverKey, startDiscovery, type DiscoveryEvent } from '../shared/discovery';
import { appPreloadPath, configurePermissions, guardNavigation, installNativeBridge, resourceRoot } from '../shared/nativeBridge';
import { readStore, rememberServer, writeStore, type ClientStore, type SavedServer } from './store';
import { logError, logInfo } from '../utils';

declare const __REMED_UPDATE_REPO__: string;

type RadarReason = 'first-run' | 'unreachable' | 'other-server' | 'change';

const STARTUP_PROBE_MS = 1500;
const HEALTH_INTERVAL_MS = 4000;
const HEALTH_TIMEOUT_MS = 2500;

let store: ClientStore = readStore();
// The secure-context exception is read once by Chromium at startup (checked in
// the Phase 0 spike: appending it later has no effect). Origins added after this
// point need a relaunch.
const startupOrigins = new Set(store.trustedOrigins.filter(needsSecureOriginException));
if (startupOrigins.size) app.commandLine.appendSwitch('unsafely-treat-insecure-origin-as-secure', [...startupOrigins].join(','));

let mainWindow: BrowserWindow | null = null;
let overlay: WebContentsView | null = null;
let current: SavedServer | null = null;
let discovery: ReturnType<typeof startDiscovery> | null = null;
let radarReason: RadarReason = 'first-run';
let pendingServer: SavedServer | null = null;
let healthTimer: NodeJS.Timeout | null = null;
let healthFailures = 0;
let offline = false;
let pageLoadFailed = false;
const discovered = new Map<string, ServerInfo>();

const uiFile = (name: string) => join(resourceRoot(), 'client-ui', name);
const uiDirectoryUrl = pathToFileURL(join(resourceRoot(), 'client-ui') + '/').href;
const isTrustedOrigin = (origin: string) => Boolean(current && origin === current.origin);
const isUiSender = (event: IpcMainEvent | IpcMainInvokeEvent) => (event.senderFrame?.url || '').startsWith(uiDirectoryUrl);

function send(event: unknown) {
  if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents.getURL().startsWith(uiDirectoryUrl)) {
    mainWindow.webContents.send('connect:event', event);
  }
  if (overlay && !overlay.webContents.isDestroyed()) overlay.webContents.send('connect:event', event);
}

function setTitle(suffix?: string) {
  mainWindow?.setTitle(suffix ? `REMED — ${suffix}` : 'REMED');
}

// ---------------------------------------------------------------- connection

function sameServer(info: ServerInfo, saved: SavedServer) {
  return !info.serverId || !saved.serverId || info.serverId === saved.serverId;
}

async function openServer(info: ServerInfo) {
  store = rememberServer(store, info);
  writeStore(store);
  if (needsSecureOriginException(info.origin) && !startupOrigins.has(info.origin)) {
    void logInfo('Relaunching to allow microphone access for', info.origin);
    send({ type: 'relaunching', server: info });
    app.relaunch();
    setTimeout(() => app.exit(0), 150);
    return;
  }
  stopDiscovery();
  current = store.lastServer;
  pageLoadFailed = false;
  setOffline(false);
  setTitle(`${info.name} (${info.host})`);
  void logInfo('Opening REMED from', info.origin);
  try {
    await mainWindow?.loadURL(`${info.origin}/`);
  } catch (error) {
    // did-fail-load already switched to the reconnection overlay.
    void logError('Loading', info.origin, 'failed:', error instanceof Error ? error.message : String(error));
  }
  startHealthChecks();
}

async function showRadar(reason: RadarReason) {
  radarReason = reason;
  current = null;
  stopHealthChecks();
  setOffline(false);
  setTitle();
  await mainWindow?.loadFile(uiFile('connect.html'));
}

async function connectAtStartup() {
  const saved = store.lastServer;
  if (!saved) return showRadar('first-run');
  pendingServer = saved;
  await mainWindow?.loadFile(uiFile('connect.html'));
  let info = await probeServer(saved.host, saved.port, STARTUP_PROBE_MS, { allowLegacy: !saved.serverId });
  if (!info) info = await probeServer(saved.host, saved.port, STARTUP_PROBE_MS, { allowLegacy: !saved.serverId });
  pendingServer = null;
  if (info && sameServer(info, saved)) return openServer(info);
  void logInfo('Saved server', saved.origin, info ? 'is now another server' : 'is unreachable', '- starting discovery');
  radarReason = info ? 'other-server' : 'unreachable';
  send({ type: 'state', state: await radarState() });
}

// ---------------------------------------------------------------- discovery

function stopDiscovery() {
  discovery?.stop();
  discovery = null;
}

function onDiscovery(event: DiscoveryEvent) {
  if (event.type === 'server') {
    discovered.set(serverKey(event.server), event.server);
    // The usual server is back, possibly under a new address (DHCP): reconnect
    // without asking, unless the user explicitly chose to change servers.
    const saved = store.lastServer;
    if (radarReason !== 'change' && saved?.serverId && event.server.serverId === saved.serverId) {
      void logInfo('Saved server found at', event.server.origin);
      send(event);
      void openServer(event.server);
      return;
    }
  }
  if (event.type === 'server-lost') discovered.delete(event.key);
  send(event);
}

function startRadarDiscovery() {
  stopDiscovery();
  discovered.clear();
  discovery = startDiscovery({ onEvent: onDiscovery });
}

async function radarState() {
  return {
    phase: pendingServer ? 'checking-saved' : 'radar',
    reason: radarReason,
    pendingServer,
    current,
    lastServer: store.lastServer,
    servers: [...discovered.values()],
  };
}

// ---------------------------------------------------------------- health

function stopHealthChecks() {
  if (healthTimer) clearInterval(healthTimer);
  healthTimer = null;
  healthFailures = 0;
}

function startHealthChecks() {
  stopHealthChecks();
  healthTimer = setInterval(async () => {
    const server = current;
    if (!server) return;
    const info = await probeServer(server.host, server.port, HEALTH_TIMEOUT_MS, { allowLegacy: !server.serverId });
    if (current !== server) return;
    if (info && sameServer(info, server)) {
      healthFailures = 0;
      if (offline) {
        void logInfo('Server reachable again:', server.origin);
        setOffline(false);
        if (pageLoadFailed) {
          pageLoadFailed = false;
          void mainWindow?.loadURL(`${server.origin}/`).catch(() => undefined);
        }
      }
      return;
    }
    healthFailures++;
    if (healthFailures >= 2 && !offline) {
      void logInfo('Server unreachable:', server.origin, info ? '(another server answers)' : '');
      setOffline(true, info ? 'other-server' : 'unreachable');
    }
  }, HEALTH_INTERVAL_MS);
}

function layoutOverlay() {
  if (!overlay || !mainWindow) return;
  const [width, height] = mainWindow.getContentSize();
  overlay.setBounds({ x: 0, y: 0, width, height });
}

function setOffline(value: boolean, reason: 'unreachable' | 'other-server' = 'unreachable') {
  offline = value;
  if (!mainWindow) return;
  if (!value) {
    if (overlay) {
      mainWindow.contentView.removeChildView(overlay);
      overlay.webContents.close();
      overlay = null;
    }
    return;
  }
  if (overlay) {
    send({ type: 'offline', reason, server: current });
    return;
  }
  overlay = new WebContentsView({
    webPreferences: { preload: appPreloadPath(), sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  overlay.setBackgroundColor('#00000000');
  mainWindow.contentView.addChildView(overlay);
  layoutOverlay();
  void overlay.webContents.loadFile(uiFile('offline.html'), { query: { reason } });
}

// ---------------------------------------------------------------- window & IPC

function createWindow() {
  mainWindow = new BrowserWindow({
    title: 'REMED',
    width: 1280,
    height: 820,
    minWidth: 720,
    minHeight: 560,
    show: false,
    autoHideMenuBar: true,
    backgroundColor: '#f1f6fb',
    webPreferences: { preload: appPreloadPath(), sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  mainWindow.once('ready-to-show', () => mainWindow?.show());
  mainWindow.on('page-title-updated', event => event.preventDefault());
  mainWindow.on('resize', layoutOverlay);
  mainWindow.on('closed', () => {
    mainWindow = null;
    stopDiscovery();
    stopHealthChecks();
  });
  const contents = mainWindow.webContents;
  guardNavigation(contents, url => url.startsWith(uiDirectoryUrl) || Boolean(current && url.startsWith(`${current.origin}/`)));
  contents.on('did-fail-load', (_event, errorCode, description, url, isMainFrame) => {
    if (!isMainFrame || errorCode === -3 || !current || !url.startsWith(current.origin)) return;
    void logError('Page load failed:', url, errorCode, description);
    pageLoadFailed = true;
    setOffline(true);
  });
  contents.on('render-process-gone', (_event, details) => {
    void logError('Renderer gone:', details.reason);
    if (details.reason !== 'clean-exit' && current) void mainWindow?.loadURL(`${current.origin}/`).catch(() => undefined);
  });
}

function registerIpc() {
  ipcMain.handle('connect:state', event => {
    if (!isUiSender(event)) throw new Error('Refusé');
    return radarState();
  });
  ipcMain.on('connect:scan', event => {
    if (isUiSender(event) && !pendingServer) startRadarDiscovery();
  });
  ipcMain.handle('connect:connect', async (event, target: { address?: string; origin?: string }) => {
    if (!isUiSender(event)) throw new Error('Refusé');
    const raw = target?.origin || target?.address || '';
    const address = parseServerAddress(raw);
    if (!address) return { ok: false, error: 'Adresse invalide. Exemple : 192.168.1.10 ou 192.168.1.10:3137' };
    const label = `${address.host}:${address.port}`;
    const info = await probeServer(address.host, address.port, 4000, { allowLegacy: true });
    if (!info) return { ok: false, error: `Aucun serveur REMED ne répond à ${label}. Vérifiez l’adresse et que REMED Serveur est ouvert sur cet ordinateur.` };
    void openServer(info);
    return { ok: true, server: info, relaunch: needsSecureOriginException(info.origin) && !startupOrigins.has(info.origin) };
  });
  ipcMain.on('connect:retry', event => {
    if (!isUiSender(event) || !current) return;
    const server = current;
    void probeServer(server.host, server.port, HEALTH_TIMEOUT_MS, { allowLegacy: !server.serverId }).then(info => {
      if (info && sameServer(info, server) && current === server) {
        setOffline(false);
        pageLoadFailed = false;
        void mainWindow?.loadURL(`${server.origin}/`).catch(() => undefined);
      } else send({ type: 'retry-failed' });
    });
  });
  // Also reachable from the REMED page (window.remedDesktop.changeServer).
  // From the reconnection overlay the saved server may come back under a new
  // address, so automatic reconnection stays on; an explicit change turns it off.
  ipcMain.on('connect:open-radar', () => void showRadar(offline ? 'unreachable' : 'change'));
}

function buildMenu() {
  const changeServer: MenuItemConstructorOptions = {
    label: 'Changer de serveur…',
    accelerator: 'CmdOrCtrl+Shift+K',
    click: () => void showRadar('change'),
  };
  const template: MenuItemConstructorOptions[] = [
    ...(process.platform === 'darwin'
      ? [{ label: 'REMED', submenu: [{ role: 'about', label: 'À propos de REMED' }, { type: 'separator' }, changeServer, { type: 'separator' }, { role: 'hide', label: 'Masquer REMED' }, { role: 'hideOthers', label: 'Masquer les autres' }, { role: 'unhide', label: 'Tout afficher' }, { type: 'separator' }, { role: 'quit', label: 'Quitter REMED' }] } as MenuItemConstructorOptions]
      : [{ label: 'Fichier', submenu: [changeServer, { type: 'separator' }, { role: 'quit', label: 'Quitter' }] } as MenuItemConstructorOptions]),
    { label: 'Édition', submenu: [{ role: 'undo', label: 'Annuler' }, { role: 'redo', label: 'Rétablir' }, { type: 'separator' }, { role: 'cut', label: 'Couper' }, { role: 'copy', label: 'Copier' }, { role: 'paste', label: 'Coller' }, { role: 'selectAll', label: 'Tout sélectionner' }] },
    { label: 'Affichage', submenu: [{ role: 'reload', label: 'Actualiser' }, { role: 'forceReload', label: 'Forcer l’actualisation' }, { role: 'toggleDevTools', label: 'Outils de développement' }, { type: 'separator' }, { role: 'resetZoom', label: 'Taille réelle' }, { role: 'zoomIn', label: 'Agrandir' }, { role: 'zoomOut', label: 'Réduire' }, { type: 'separator' }, { role: 'togglefullscreen', label: 'Plein écran' }] },
    { label: 'Fenêtre', submenu: [{ role: 'minimize', label: 'Réduire' }, { role: 'zoom', label: 'Zoom' }, ...(process.platform === 'darwin' ? [{ type: 'separator' }, { role: 'front', label: 'Tout ramener au premier plan' }] as MenuItemConstructorOptions[] : [])] },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

if (started || !app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow?.isMinimized()) mainWindow.restore();
    mainWindow?.show();
    mainWindow?.focus();
  });
  app.whenReady().then(async () => {
    if (app.isPackaged && __REMED_UPDATE_REPO__) updateElectronApp({ repo: __REMED_UPDATE_REPO__ });
    installNativeBridge(isTrustedOrigin);
    configurePermissions(session.defaultSession, isTrustedOrigin);
    registerIpc();
    buildMenu();
    createWindow();
    await connectAtStartup();
  });
  app.on('activate', () => {
    if (!mainWindow) {
      createWindow();
      void connectAtStartup();
    }
  });
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}
