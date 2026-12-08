import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * REMED Serveur owns its PostgreSQL. Since 30 Sept 2026 the backend only
 * connects to an existing server (remed_web 82591c40), so the desktop app
 * initialises, starts and stops a private cluster under userData/postgresql:
 *   cluster/            data directory (PG_VERSION once initialised)
 *   credentials.json    { user, password }, readable by this user only
 * Binaries come from the @embedded-postgres platform package. Start and stop go
 * through pg_ctl: on Windows it drops administrator rights (postgres.exe refuses
 * to run as an administrator, the usual case on cabinet PCs), and it stops the
 * server cleanly instead of killing it. The cluster listens on loopback only;
 * workstations go through the backend.
 */

export type PostgresConnection = { host: string; port: number; user: string; password: string; database: string };

const PLATFORM_PACKAGES: Record<string, string> = {
  'darwin-arm64': 'darwin-arm64',
  'darwin-x64': 'darwin-x64',
  'linux-x64': 'linux-x64',
  'linux-arm64': 'linux-arm64',
  'win32-x64': 'windows-x64',
};

// The bundler must not rewrite these imports of files outside app.asar.
const importFile = new Function('url', 'return import(url)') as (url: string) => Promise<Record<string, string>>;

function run(file: string, args: string[], timeoutMs = 120_000) {
  return new Promise<{ code: number; output: string }>(resolve => {
    execFile(file, args, { windowsHide: true, timeout: timeoutMs }, (error, stdout, stderr) => {
      const code = error ? (typeof (error as NodeJS.ErrnoException & { code?: unknown }).code === 'number' ? Number((error as { code: number }).code) : 1) : 0;
      resolve({ code, output: `${stdout}${stderr}`.trim() });
    });
  });
}

/**
 * `pg_ctl start` without pipes: the server it launches inherits pg_ctl's
 * handles, and on Windows a captured stdout kept the call waiting until the
 * timeout (120 s per start, measured on 18 Nov 2026). Its output goes to the log file.
 */
function runDetached(file: string, args: string[], timeoutMs = 120_000) {
  return new Promise<number>(resolve => {
    const child = spawn(file, args, { windowsHide: true, stdio: 'ignore' });
    const timer = setTimeout(() => { child.kill(); resolve(1); }, timeoutMs);
    child.once('error', () => { clearTimeout(timer); resolve(1); });
    child.once('exit', code => { clearTimeout(timer); resolve(code ?? 1); });
  });
}

function readCredentials(dataRoot: string) {
  const path = join(dataRoot, 'credentials.json');
  try {
    const credentials = JSON.parse(readFileSync(path, 'utf8'));
    if (typeof credentials?.user === 'string' && typeof credentials?.password === 'string') return credentials as { user: string; password: string };
  } catch {
    // created below
  }
  const credentials = { user: 'remed', password: randomBytes(24).toString('base64url') };
  writeFileSync(path, JSON.stringify(credentials, null, 2), { mode: 0o600 });
  chmodSync(path, 0o600);
  return credentials;
}

async function binaries(modulesDir: string) {
  const name = PLATFORM_PACKAGES[`${process.platform}-${process.arch}`];
  if (!name) throw new Error(`PostgreSQL is not bundled for ${process.platform}-${process.arch}.`);
  const entry = join(modulesDir, '@embedded-postgres', name, 'dist', 'index.js');
  if (!existsSync(entry)) throw new Error(`PostgreSQL binaries are missing (${entry}).`);
  const { pg_ctl, initdb } = await importFile(pathToFileURL(entry).href);
  return { pg_ctl, initdb };
}

export async function startLocalPostgres({ dataRoot, modulesDir, port, database, logFile, log }: {
  dataRoot: string;
  modulesDir: string;
  port: number;
  database: string;
  logFile: string;
  log: (line: string) => void;
}): Promise<{ connection: PostgresConnection; stop: () => Promise<void> }> {
  mkdirSync(dataRoot, { recursive: true });
  const credentials = readCredentials(dataRoot);
  const clusterDir = join(dataRoot, 'cluster');
  const { pg_ctl, initdb } = await binaries(modulesDir);

  if (!existsSync(join(clusterDir, 'PG_VERSION'))) {
    log(`Initialising PostgreSQL cluster in ${clusterDir}`);
    rmSync(clusterDir, { recursive: true, force: true });
    const passwordFile = join(dataRoot, `.pw-${randomBytes(6).toString('hex')}`);
    writeFileSync(passwordFile, credentials.password, { mode: 0o600 });
    try {
      const result = await run(initdb, ['-D', clusterDir, '-U', credentials.user, `--pwfile=${passwordFile}`, '--auth=scram-sha-256', '--encoding=UTF8', '--locale=C']);
      log(result.output);
      if (result.code !== 0) throw new Error(`PostgreSQL initialisation failed: ${result.output.split('\n').slice(-3).join(' ')}`);
    } finally {
      rmSync(passwordFile, { force: true });
    }
  }

  // A server left running by a crash or a killed process is stopped first, so
  // the configured port and options always apply.
  if ((await run(pg_ctl, ['status', '-D', clusterDir])).code === 0) {
    log('Stopping a PostgreSQL server left running');
    await run(pg_ctl, ['stop', '-D', clusterDir, '-m', 'fast', '-w', '-t', '60']);
  }
  const startedAt = Date.now();
  const started = await runDetached(pg_ctl, ['start', '-D', clusterDir, '-l', logFile, '-w', '-t', '90', '-o', `-p ${port} -c listen_addresses=127.0.0.1`]);
  log(`pg_ctl start: exit ${started} in ${Date.now() - startedAt} ms`);
  if (started !== 0) {
    throw new Error(`PostgreSQL could not start on port ${port}. Another program may use this port (set POSTGRES_PORT), or see ${logFile}.`);
  }

  type PgClient = { connect(): Promise<void>; query(text: string, values?: unknown[]): Promise<{ rowCount: number | null }>; end(): Promise<void> };
  const { Client } = createRequire(join(modulesDir, 'pg', 'package.json'))('pg') as { Client: new (options: object) => PgClient };
  const client = new Client({ host: '127.0.0.1', port, user: credentials.user, password: credentials.password, database: 'postgres' });
  await client.connect();
  try {
    const existing = await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [database]);
    if (!existing.rowCount) {
      log(`Creating database ${database}`);
      await client.query(`CREATE DATABASE "${database.replace(/"/g, '""')}" ENCODING 'UTF8' TEMPLATE template0`);
    }
  } finally {
    await client.end();
  }

  let stopped = false;
  return {
    connection: { host: '127.0.0.1', port, user: credentials.user, password: credentials.password, database },
    stop: async () => {
      if (stopped) return;
      stopped = true;
      const result = await run(pg_ctl, ['stop', '-D', clusterDir, '-m', 'fast', '-w', '-t', '60']);
      log(result.output);
      if (result.code !== 0) throw new Error(`PostgreSQL did not stop cleanly: ${result.output}`);
    },
  };
}
