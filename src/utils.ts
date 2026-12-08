import chalk from "chalk";
import { mkdirSync } from "fs";
import { appendFile, mkdtemp, rename, rm } from "fs/promises";
import { join } from "path";
import { app, Notification } from "electron";
import { pathExistsSync } from "fs-extra";
import { spawn } from "child_process";

if (process.env.REMED_USER_DATA_DIR) app.setPath('userData', process.env.REMED_USER_DATA_DIR);
export const appDir = app.getPath('userData');
export const logDir = join(appDir, 'logs');
export const databaseDir = join(appDir,  'data');
export const dbPath = join(databaseDir, 'remed.db');
// export const resourcesPath = app.isPackaged ? process.resourcesPath : join(__dirname, '../..', 'resources');
export const resourcesPath = app.isPackaged ? process.resourcesPath : join(app.getAppPath(), '.web-build');

mkdirSync(logDir, { recursive: true });
mkdirSync(databaseDir, { recursive: true });


console.log('PROD Log Dir:', appDir);
console.log('Log Dir:', logDir);

const logLine = async (logPath : string, ...args : unknown[]) => {
  const timestamp = new Date().toISOString().replace(/\..+/, '');
  await appendFile(logPath,`[${timestamp}] ${args.join(" ")}\n`);
}

export const log = async (...args : unknown[]) => {
  console.log(chalk.whiteBright(args));
  const logPath = join(logDir, 'app.log');
  await logLine(logPath, ...args);
}

export const logServer = async (...args : unknown[]) => {
  const prefixedArgs = ['[SERVER]', ...args];
  console.log(chalk.whiteBright(...prefixedArgs));
  const logPath = join(logDir, 'server.log');
  logLine(logPath, ...prefixedArgs);
}

export const logDebug = async (...args : unknown[]) => {
  const prefixedArgs = ['[DEBUG]', ...args];
  console.log(chalk.blueBright(...prefixedArgs));
  await logLine(join(logDir, 'app.log'), ...prefixedArgs);
};

export const logError = async (...args : unknown[]) => {
  const prefixedArgs = ['[ERROR]', ...args];
  console.log(chalk.redBright(...prefixedArgs));
  await logLine(join(logDir, 'app.log'), ...prefixedArgs);
};

export const logSuccess = async (...args : unknown[]) => {
  const prefixedArgs = ['[SUCCESS]', ...args];
  console.log(chalk.greenBright(...prefixedArgs));
  await logLine(join(logDir, 'app.log'), ...prefixedArgs);
};

export const logWarning = async (...args : unknown[]) => {
  const prefixedArgs = ['[WARNING]', ...args];
  console.log(chalk.yellowBright(...prefixedArgs));
  await logLine(join(logDir, 'app.log'), ...prefixedArgs);
};

export const logInfo = async (...args : unknown[]) => {
  const prefixedArgs = ['[INFO]', ...args];
  console.log(chalk.cyanBright(...prefixedArgs));
  await logLine(join(logDir, 'app.log'), ...prefixedArgs);
};

function extractFile(archivePath: string, destination: string) {
  return new Promise<number>((resolve, reject) => {
    //TODO: bundle 7z binary with app
    const platformFolder = process.platform === "darwin" ? "darwin/7zz" : process.platform === "linux" ? "linux/7zz" : "win32/7za.exe"
    const binaryPath = join(app.isPackaged ? process.resourcesPath : app.getAppPath(), "bin", platformFolder);
    const sevenZip = spawn(binaryPath, ["x", archivePath, `-o${destination}`, '-y']);
    sevenZip.once('error', reject);
    
    sevenZip.stdout.on("data", (chunk) => logDebug(chunk))
    sevenZip.stderr.on("data", (chunk) => logError(chunk))

    sevenZip.on("close", (code) => {
      if (code === 0) {
        logInfo("Extraction successful!");
        resolve(code);
      } else {
        reject(new Error(`7z exited with code ${code}`));
      }
    });
  });
}

export async function extractDBtoUserDir() {
  logInfo(dbPath,pathExistsSync(dbPath) ? "exists" : "does not exist");
  if (!pathExistsSync(dbPath)) {
    const dbArchivePath = join(app.isPackaged ? process.resourcesPath : app.getAppPath(), "data", 'db.7z');

    if (pathExistsSync(dbArchivePath)) {
      logInfo('Extracting base db to', databaseDir);
      const start = performance.now();
      const temporary = await mkdtemp(join(databaseDir, '.extract-'));
      try {
        await extractFile(dbArchivePath, temporary);
        const extracted = join(temporary, 'remed.db');
        if (!pathExistsSync(extracted)) throw new Error(`Database archive must contain remed.db: ${dbArchivePath}`);
        await rename(extracted, dbPath);
      } finally {
        await rm(temporary, { recursive: true, force: true });
      }
      logDebug("Extracted in", (performance.now() - start).toFixed(2), "ms");
    } else {
      throw new Error(`Database archive not found at ${dbArchivePath}`);
    }
  }else logInfo('Database path:', dbPath, "exists. Skipping extraction.");
}

export function showNotification(title : string, body: string) {
  if (Notification.isSupported()) {
    new Notification({
      title,
      body,
      silent: true
    }).show();
  }
}
