import { app, BrowserWindow, dialog, powerMonitor, session, utilityProcess, type UtilityProcess } from 'electron';
import { createWriteStream, existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import started from 'electron-squirrel-startup';
import { updateElectronApp } from 'update-electron-app';
import { appDir, dbPath, extractDBtoUserDir, logDir, logError, logInfo, resourcesPath } from './utils';
import { appPreloadPath, configurePermissions, guardNavigation, installNativeBridge } from './shared/nativeBridge';
import { publishServer } from './shared/discovery';
import {
  configureLoginItemOnce,
  confirmQuit,
  createServerTray,
  ensureWindowsFirewallRule,
  readServerSettings,
  serverDisplayName,
  wasStartedInBackground,
  type DesktopStatus,
} from './server/desktopServer';
import { startLocalPostgres } from './server/postgres';

declare const __REMED_UPDATE_REPO__: string;
declare const __REMED_DEFAULT_DB_TYPE__: string;
declare const __REMED_CENTRAL_SERVER_URL__: string;
// Build-time defaults of a cabinet's REMED Serveur (see vite.main.config.ts). Read
// lazily below (launchServerProcess, createWindow), after these assignments.
if (!process.env.DB_TYPE && __REMED_DEFAULT_DB_TYPE__) process.env.DB_TYPE = __REMED_DEFAULT_DB_TYPE__;
if (!process.env.CENTRAL_SERVER_URL && __REMED_CENTRAL_SERVER_URL__) process.env.CENTRAL_SERVER_URL = __REMED_CENTRAL_SERVER_URL__;

const smokeTest = process.argv.includes('--smoke-test');
const port = Number(process.env.REMED_PORT || 3137);
const serverUrl = `http://127.0.0.1:${port}`;
// Workstations reach the backend on every interface; the smoke test stays on loopback.
const listenHost = process.env.REMED_LISTEN_HOST || (smokeTest ? '127.0.0.1' : '0.0.0.0');
// Read when the server actually starts: `--quit` and second instances must not
// write anything into the user's data directory.
let settingsCache: ReturnType<typeof readServerSettings> | null = null;
const serverSettings = () => (settingsCache ??= readServerSettings());
let serverProcess: UtilityProcess | null = null;
let serverReady: Promise<void> | null = null;
let mainWindow: BrowserWindow | null = null;
let progressWindow: BrowserWindow | null = null;
let tray: ReturnType<typeof createServerTray> | null = null;
let unpublish: (() => void) | null = null;
let stopPostgres: (() => Promise<void>) | null = null;
let quitting = false;
let quitConfirmed = false;
let creatingWindow = false;

const isTrustedOrigin = (origin: string) => origin === serverUrl;

function launchServerProcess(): Promise<void> {
  if (serverReady) return serverReady;
  serverReady = (async () => {
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('REMED_PORT must be a valid TCP port.');
    const backend = join(resourcesPath, 'backend');
    if (process.env.DB_TYPE !== 'sqlite' && existsSync(dbPath) && !existsSync(join(appDir, 'postgresql', 'cluster', 'PG_VERSION'))) {
      throw new Error('This installation has an existing SQLite database. Run the explicit PostgreSQL migration before switching this desktop installation, or launch with DB_TYPE=sqlite.');
    }
    const uploads = join(appDir, 'uploads');
    const backups = join(appDir, 'backups');
    await Promise.all([mkdir(uploads, { recursive: true }), mkdir(backups, { recursive: true })]);
    const database = await ensureDatabase(backend);
    await new Promise<void>((resolve, reject) => {
      const child = utilityProcess.fork(join(backend, smokeTest ? 'runtime-check.cjs' : 'dist/app.cjs'), [], {
        cwd: backend,
        serviceName: 'Remed backend',
        stdio: 'pipe',
        env: {
          ...process.env,
          NODE_ENV: 'production', PORT: String(port), HOST: listenHost,
          BASE_URL: serverUrl, BACKEND_BASE_URL: serverUrl,
          SQLITE_DB_PATH: dbPath,
          POSTGRES_DATA_DIR: join(appDir, "postgresql"),
          POSTGRES_DB: process.env.POSTGRES_DB || "remed_lean",
          ...database,
          PATCH_DB_PATH: join(appDir, 'data', 'patch.db'),
          SQLITE_DB_BACKUPS_DIR: backups, LOGS_DIR: logDir, REMED_AI_LOGS_DIR: logDir, UPLOADS_DIR: uploads,
          PUBLIC_URL: join(backend, 'public'),
          FRONTEND_OUT_DIR: join(resourcesPath, 'frontend'),
          SESSION_SECRET: process.env.SESSION_SECRET || serverSettings().sessionSecret,
          REMED_SERVER_ID: serverSettings().serverId,
          REMED_SERVER_NAME: process.env.REMED_SERVER_NAME || serverDisplayName(),
          REMED_DESKTOP_VERSION: app.getVersion(),
        },
      });
      serverProcess = child;
      const output = createWriteStream(join(logDir, 'server.log'), { flags: 'a' });
      child.stdout?.pipe(output, { end: false });
      child.stderr?.pipe(output, { end: false });
      let ready = false;
      const timeout = setTimeout(() => {
        reject(new Error(`Backend startup timed out. See ${join(logDir, 'server.log')}`));
        child.kill();
      }, 120_000);
      child.on('message', (message) => {
        if (message?.type === 'server-started') {
          ready = true;
          clearTimeout(timeout);
          void logInfo('Backend ready at', serverUrl, 'listening on', listenHost);
          resolve();
        }
      });
      child.once('exit', (code) => {
        clearTimeout(timeout);
        output.end();
        serverProcess = null;
        serverReady = null;
        const error = new Error(`Backend exited (${code}). See ${join(logDir, 'server.log')}`);
        if (!ready) reject(error);
        else if (!quitting) {
          void logError(error.message);
          if (!smokeTest) dialog.showErrorBox('Remed backend stopped', error.message);
          quitConfirmed = true;
          app.quit();
        }
      });
    });
  })();
  serverReady.catch(() => { serverReady = null; });
  return serverReady;
}

/**
 * Starts the private PostgreSQL cluster unless SQLite or an external server
 * (POSTGRES_HOST) is configured; returns the backend's connection variables.
 */
async function ensureDatabase(backend: string): Promise<Record<string, string>> {
  if (process.env.DB_TYPE === 'sqlite' || process.env.POSTGRES_HOST) return {};
  if (!stopPostgres) {
    const postgres = await startLocalPostgres({
      dataRoot: join(appDir, 'postgresql'),
      modulesDir: join(backend, 'node_modules'),
      port: Number(process.env.POSTGRES_PORT || 5433),
      database: process.env.POSTGRES_DB || 'remed_lean',
      logFile: join(logDir, 'postgres.log'),
      log: line => { if (line) void logInfo('[postgres]', line); },
    });
    stopPostgres = async () => {
      stopPostgres = null;
      try { await postgres.stop(); } catch (error) { void logError('PostgreSQL stop failed:', error instanceof Error ? error.message : String(error)); }
    };
    postgresConnection = postgres.connection;
  }
  const connection = postgresConnection!;
  return {
    DB_TYPE: 'postgresql',
    POSTGRES_HOST: connection.host,
    POSTGRES_PORT: String(connection.port),
    POSTGRES_USER: connection.user,
    POSTGRES_PASSWORD: connection.password,
    POSTGRES_DB: connection.database,
  };
}
let postgresConnection: Awaited<ReturnType<typeof startLocalPostgres>>['connection'] | null = null;

/** Asks the backend how many workstations are connected (null if it does not answer). */
function getDesktopStatus(): Promise<DesktopStatus> {
  const child = serverProcess;
  if (!child) return Promise.resolve(null);
  return new Promise(resolve => {
    const timer = setTimeout(() => { child.removeListener('message', listener); resolve(null); }, 1500);
    const listener = (message: any) => {
      if (message?.type !== 'desktop-status') return;
      clearTimeout(timer);
      child.removeListener('message', listener);
      resolve({ connections: Number(message.connections) || 0, workstations: Number(message.workstations) || 0 });
    };
    child.on('message', listener);
    child.postMessage({ type: 'desktop-status' });
  });
}

function showWindow() {
  if (!mainWindow) return void createWindow(true);
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

async function createWindow(visible = true) {
  if (creatingWindow || mainWindow) return;
  creatingWindow = true;
  try {
    mainWindow = new BrowserWindow({
      title: `REMED Serveur ${app.getVersion()}`, width: 1280, height: 800, show: false, autoHideMenuBar: true,
      webPreferences: { preload: appPreloadPath(), nodeIntegration: false, contextIsolation: true, sandbox: true },
    });
    mainWindow.on('closed', () => { mainWindow = null; });
    mainWindow.on('page-title-updated', event => event.preventDefault());
    // Workstations depend on this process: closing the window keeps the server running.
    mainWindow.on('close', event => {
      if (quitting) return;
      event.preventDefault();
      mainWindow?.hide();
    });
    if (process.platform === 'win32') mainWindow.on('query-session-end', () => { quitConfirmed = true; });
    guardNavigation(mainWindow.webContents, url => url.startsWith(`${serverUrl}/`));
    if (visible) {
      progressWindow = new BrowserWindow({
        width: 400, height: 200, resizable: false,
        webPreferences: { preload: join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true },
      });
      progressWindow.on('closed', () => { progressWindow = null; });
      await progressWindow.loadFile(join(app.isPackaged ? process.resourcesPath : app.getAppPath(), 'progress.html'));
      progressWindow.webContents.send('update-progress', { percentage: 10, message: 'Preparing database…' });
    }
    if (process.env.DB_TYPE === "sqlite") await extractDBtoUserDir();
    progressWindow?.webContents.send('update-progress', { percentage: 50, message: 'Starting Remed…' });
    await launchServerProcess();
    startNetworkPresence();
    if (mainWindow) {
      await mainWindow.loadURL(serverUrl);
      if (visible) mainWindow.show();
    }
    void ensureWindowsFirewallRule(port, mainWindow);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await logError('Initialization failed:', message);
    dialog.showErrorBox('Remed initialization failed', message);
    quitConfirmed = true;
    app.quit();
  } finally {
    progressWindow?.close();
    creatingWindow = false;
  }
}

function startNetworkPresence() {
  if (tray || smokeTest) return;
  if (listenHost !== '127.0.0.1') {
    unpublish = publishServer({ port, serverId: serverSettings().serverId, name: process.env.REMED_SERVER_NAME || serverDisplayName() });
  }
  tray = createServerTray({
    port, showWindow, getStatus: getDesktopStatus, quit: () => app.quit(),
    allowNetwork: process.platform === 'win32' && app.isPackaged ? () => void ensureWindowsFirewallRule(port, mainWindow, { force: true }) : undefined,
  });
}

async function runSmokeTest() {
  if (!process.env.REMED_USER_DATA_DIR) throw new Error('Smoke tests require isolated REMED_USER_DATA_DIR.');
  if (process.env.DB_TYPE === "sqlite") await extractDBtoUserDir();
  await launchServerProcess();
  for (const path of ['/login', '/ticket/test', '/s/test', '/public/version.txt', '/socket.io/?EIO=4&transport=polling']) {
    const response = await fetch(serverUrl + path, { signal: AbortSignal.timeout(15_000) });
    if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
    const body = await response.text();
    if (path === '/login') {
      if (!body.includes('<html')) throw new Error('Login HTML is missing');
      const assets = [...body.matchAll(/(?:src|href)="([^"#]+\.(?:js|css)(?:\?[^\"]*)?)"/g)].map(match => match[1]);
      if (!assets.length) throw new Error('Login page has no JS/CSS assets');
      for (const asset of assets) {
        const assetUrl = new URL(asset, serverUrl);
        if (assetUrl.origin !== serverUrl) continue;
        const result = await fetch(assetUrl, { signal: AbortSignal.timeout(15_000) });
        if (!result.ok) throw new Error(`Missing asset ${asset}: HTTP ${result.status}`);
        await result.arrayBuffer();
      }
    }
    console.log(`PASS ${path}`);
  }
  await new Promise<void>((resolve,reject)=>{
    const timer=setTimeout(()=>reject(new Error('Database persistence check timed out')),15000);
    const listener=(message: any)=>{
      if(!['database-checked','database-check-failed'].includes(message?.type))return;
      clearTimeout(timer);serverProcess?.removeListener('message',listener);
      if(message.type==='database-checked')resolve();else reject(new Error('Database persistence check failed'));
    };
    serverProcess!.on('message',listener);serverProcess!.postMessage({type:'check-persistence'});
  });
  console.log('REMED_SMOKE_TEST_PASSED');
}

// `remed-serveur --quit` stops the running server cleanly (backend, then
// PostgreSQL): the scripted stop for Windows, which has no SIGTERM.
const quitRequest = process.argv.includes('--quit');
if (started || !app.requestSingleInstanceLock()) {
  app.quit();
} else if (quitRequest) {
  app.exit(0); // no server running: nothing to stop
} else {
  app.on('second-instance', (_event, argv) => {
    if (argv.includes('--quit')) {
      quitConfirmed = true;
      app.quit();
      return;
    }
    if (!smokeTest && app.isReady()) showWindow();
  });
  app.whenReady().then(async () => {
    if (smokeTest) {
      let code = 0;
      try { await runSmokeTest(); }
      catch (error) { console.error(error); code = 1; }
      quitting = true;
      if (serverProcess) {
        const child = serverProcess;
        await new Promise<void>(resolve => { child.once('exit', () => resolve()); child.postMessage({ type: 'shutdown' }); });
      }
      await stopPostgres?.();
      app.exit(code);
    } else {
      if (app.isPackaged && __REMED_UPDATE_REPO__) updateElectronApp({ repo: __REMED_UPDATE_REPO__ });
      installNativeBridge(isTrustedOrigin);
      configurePermissions(session.defaultSession, isTrustedOrigin);
      configureLoginItemOnce();
      powerMonitor.on('shutdown', () => { quitConfirmed = true; });
      await createWindow(!wasStartedInBackground());
    }
  });
  app.on('activate', () => {
    if (!smokeTest && app.isReady()) showWindow();
  });
}

// The server keeps running in the tray when its window is hidden.
app.on('window-all-closed', () => undefined);
app.on('before-quit', event => {
  if (smokeTest) return;
  if (!quitConfirmed) {
    event.preventDefault();
    void getDesktopStatus().then(status => confirmQuit(status, mainWindow)).then(confirmed => {
      if (!confirmed) return;
      quitConfirmed = true;
      app.quit();
    });
    return;
  }
  quitting = true;
  unpublish?.();
  unpublish = null;
  if (serverProcess) {
    event.preventDefault();
    void logInfo('Quit: stopping the backend');
    const child = serverProcess;
    child.once('exit', () => app.quit());
    child.postMessage({ type: 'shutdown' });
    const timeout = setTimeout(() => child.kill(), 30000);
    child.once('exit', () => clearTimeout(timeout));
    return;
  }
  // The backend has closed its pool: stop PostgreSQL, then quit for good.
  const stop = stopPostgres;
  if (stop) {
    event.preventDefault();
    void logInfo('Quit: stopping PostgreSQL');
    void stop().finally(() => app.quit());
    return;
  }
  void logInfo('Quit: done');
});
app.on('will-quit', () => { tray?.destroy(); tray = null; });
// Service managers and scripted stops: same orderly shutdown as Quitter, without the dialog.
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    quitConfirmed = true;
    app.quit();
  });
}
