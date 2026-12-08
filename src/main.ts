import { app, autoUpdater, BrowserWindow, dialog, Menu, nativeImage, Tray } from 'electron';
import { join, resolve } from 'node:path';
import started from 'electron-squirrel-startup';
import { updateElectronApp } from 'update-electron-app';
import { Worker } from 'worker_threads';
import { dbPath, extractDBtoUserDir, logDebug, logDir, logError, logInfo, logServer, showNotification } from './utils';

const checkRuntime = process.argv.includes('--check-runtime');
if (!checkRuntime) updateElectronApp();

let serverProcess : Worker | null = null;

let mainWindow : BrowserWindow | null = null;

let progressWindow : BrowserWindow | null = null;

let tray : Tray | null = null;

// Closing the window only hides it: the backend keeps serving until "Quit" is
// chosen from the tray (or the OS / an update asks the app to quit).
let isQuitting = false;
let trayHintShown = false;

// The backend upgrades older databases before it listens (one-time migrations
// can take minutes on large installs), so startup gets a generous limit.
const BACKEND_STARTUP_TIMEOUT_MS = 5 * 60_000;

const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

async function launchServerProcess(){
  return new Promise<void>((res, reject) => {
    try {
      const serverPath = app.isPackaged ? resolve(join(process.resourcesPath, 'backend', 'app.cjs')) : resolve(app.getAppPath(), 'backend', 'app.cjs');
      logDebug('serverPath', serverPath);
      const FRONTEND_OUT_DIR = app.isPackaged ? join(process.resourcesPath, 'frontend') : join(__dirname, '../..', 'frontend');
      logDebug('FRONTEND_OUT_DIR', FRONTEND_OUT_DIR);

      logDebug('DB_PATH', dbPath);
      //TODO: move `UPLOADS_DIR` to `{appDir/uploads}`
      const UPLOADS_DIR = app.isPackaged ? join(app.getPath('userData'), 'uploads/') : join(app.getAppPath(), 'backend', 'public/uploads/') ;
      logDebug('UPLOADS_DIR', UPLOADS_DIR);
      const SQLITE_DB_BACKUPS_DIR = join(app.getPath('userData'), 'backups');
      const DOCX_JAVASCRIPT_WORKER_PATH = join(serverPath, '..', 'docx-javascript-worker.cjs');
      const env = { PORT: '3000', BACKEND_PORT: '3000', NODE_ENV: 'production', SQLITE_DB_PATH: dbPath, SQLITE_DB_BACKUPS_DIR, LOGS_DIR: logDir, UPLOADS_DIR, FRONTEND_OUT_DIR, DOCX_JAVASCRIPT_WORKER_PATH};
      serverProcess = new Worker(serverPath, { env, stdout: true, stderr: true });
      serverProcess.stdout.on('data', (message) => { void logServer(message.toString()); });
      serverProcess.stderr.on('data', (message) => { void logServer(message.toString()); });
      const startupTimeout = setTimeout(() => {
        reject(new Error(`Backend did not become ready within ${BACKEND_STARTUP_TIMEOUT_MS / 60000} minutes`));
        void serverProcess?.terminate();
      }, BACKEND_STARTUP_TIMEOUT_MS);

      serverProcess?.on('error', (error) => {
        clearTimeout(startupTimeout);
        logError('Server Process:', error);
        logServer(error);
        reject(error);
      });

      // serverProcess?.stdout.on('data', (message) => {
      //   clearTimeout(startupTimeout);
      //   logServer(message);
      // });

      serverProcess?.on('exit', (code : number) => {
        clearTimeout(startupTimeout);
        logInfo('Server process exited with code:', code);
        reject(new Error(`Backend exited before startup completed (code ${code})`));
      });

      serverProcess?.on('message', async (message) => {
        if (message && message.type === 'server-started') {
          clearTimeout(startupTimeout);
          //TODO: 1- send the server-started event from the server
          await logInfo("=*=*=*=*=*= Server process started successfully =*=*=*=*=*=");
          try {
            await mainWindow.loadURL('http://localhost:3000');
            res();
          } catch (error) {
            reject(error);
          }
        }
      });

    } catch (error) {
      const errMessage = 'Error loading server process\n' + (error instanceof Error ? error.message : 'Unknown error');
      logError(errMessage);
      reject(errMessage);
    }
  });
}


// serverProcess.postMessage("ping");
// serverProcess.postMessage({ action: 'start' });

async function createProgressWindow() {
  progressWindow = new BrowserWindow({
    title: 'Starting Remed',
    width: 440,
    height: 230,
    backgroundColor: '#eef2f7',
    modal: true,
    parent: mainWindow, // your main window
    show: false,
    resizable: false,
    maximizable: false,
    minimizable: false,
    autoHideMenuBar: true,
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false
    }
  });
  const progressFile = app.isPackaged  ? join(process.resourcesPath, 'progress.html') : join(app.getAppPath(), 'progress.html');
  await progressWindow.loadFile(progressFile);
  progressWindow.show();
}


function updateProgress(percentage : number, message?: string) {
  mainWindow.setProgressBar(percentage/100);
  if (percentage >= 100) setTimeout(() => mainWindow.setProgressBar(-1), 500);
  if (progressWindow) {
    progressWindow.webContents.send('update-progress', { percentage, message });
  }
}


function showMainWindow() {
  if (!mainWindow) return void createWindow();
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function createTray() {
  if (tray) return;
  const assetsDir = app.isPackaged ? join(process.resourcesPath, 'assets') : join(app.getAppPath(), 'assets');
  let icon = nativeImage.createFromPath(join(assetsDir, process.platform === 'win32' ? 'logo.ico' : 'logo.png'));
  if (process.platform !== 'win32') icon = icon.resize({ height: 18 });
  tray = new Tray(icon);
  tray.setToolTip(app.name);
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: `Ouvrir ${app.name}`, click: showMainWindow },
    { type: 'separator' },
    { label: `Quitter ${app.name}`, click: () => app.quit() },
  ]));
  // Windows/Linux: clicking the icon brings the window back. macOS opens the menu.
  if (process.platform !== 'darwin') tray.on('click', showMainWindow);
}

const createWindow = async () => {
  await logDebug('electron version', process.versions.electron);
  try {

    // Create the browser window.
    mainWindow = new BrowserWindow({
      title: app.name + ' ' + app.getVersion(),
      width: 1280,
      height: 800,
      webPreferences: {
        // preload: path.join(__dirname, 'preload.js'),
        nodeIntegration: false,
        nodeIntegrationInWorker: true,
        contextIsolation: true,
      },
    });



    mainWindow.on('page-title-updated', (e) => e.preventDefault());
    mainWindow.on('close', (event) => {
      if (isQuitting) return;
      event.preventDefault();
      mainWindow?.hide();
      if (!trayHintShown && process.platform !== 'darwin') {
        trayHintShown = true;
        showNotification(app.name, `${app.name} continue de fonctionner en arrière-plan. Utilisez son icône dans la barre des tâches pour l’ouvrir ou le quitter.`);
      }
    });
    mainWindow.on('closed', () => { mainWindow = null; });
    await createProgressWindow();

    // await mainWindow.loadURL('https://google.com');
    // mainWindow.webContents.openDevTools();
    updateProgress(10, "Preparing local data...");
    await extractDBtoUserDir();
    // await wait(500);
    updateProgress(50, "Starting Remed services...");
    // await wait(1000);
    await launchServerProcess();
    // updateProgress(75)
    updateProgress(100, "Opening Remed...");
    await wait(480);
    progressWindow.close();
    progressWindow = null;

  } catch (error) {
    await logError('Error during app initialization:', error);
    dialog.showErrorBox(`App Initialisation Error`, (error as Error).message);
  }
};

// A second launch (e.g. the desktop shortcut while the window is hidden) would
// start another backend on the same port: focus the running instance instead.
const shouldRun = !started && (checkRuntime || app.requestSingleInstanceLock());
if (!shouldRun) app.quit();
else app.on('second-instance', () => { if (app.isReady()) showMainWindow(); });

app.whenReady().then(async () => {
  if (!shouldRun) return;
  if (!checkRuntime) {
    createTray();
    return createWindow();
  }
  const root = app.isPackaged ? process.resourcesPath : app.getAppPath();
  const worker = new Worker(join(root, app.isPackaged ? 'runtime-check.cjs' : 'scripts/runtime-check.cjs'), {
    workerData: { backendDir: join(root, 'backend') },
  });
  let passed = false;
  const timeout = setTimeout(() => {
    console.error('Packaged runtime check timed out');
    app.exit(1);
  }, 30000);
  worker.on('message', (result) => {
    passed = result.ok === true;
    console.log('Packaged runtime check:', JSON.stringify(result));
  });
  worker.on('error', (error) => {
    console.error('Packaged runtime check failed:', error);
    clearTimeout(timeout);
    app.exit(1);
  });
  worker.on('exit', (code) => {
    clearTimeout(timeout);
    app.exit(passed && code === 0 ? 0 : 1);
  });
});

// The app lives in the tray: closing every window does not quit it.
app.on('window-all-closed', () => undefined);

app.on('activate', () => {
  if (shouldRun && !checkRuntime) showMainWindow();
});

// Squirrel/autoUpdater closes the windows before 'before-quit' fires, so the
// hide-on-close handler must step aside or the update restart never happens.
autoUpdater.on('before-quit-for-update', () => { isQuitting = true; });

// Make sure server closes and database closes when app quits
app.on('before-quit', async () => {
  isQuitting = true;
  await logInfo('Closing server process before exit...');
  serverProcess?.postMessage({ action: 'stop' });
  await serverProcess?.terminate();
  logInfo('Server process terminated successfully');
});
app.on('will-quit', () => { tray?.destroy(); tray = null; });

// app.on('ready', createWindow);

process.on('uncaughtException', async (err) => {
  await logError('Uncaught Exception:', err);
});
process.on('unhandledRejection', async (reason, promise) => {
  await logError('Unhandled Rejection at:', promise, 'reason:', reason);
});
