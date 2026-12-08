import { mkdtempSync, readFileSync, rmSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

// Packaged REMED Serveur smoke test, macOS and Windows.
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const defaultExecutable = process.platform === 'win32'
  ? join(root, `out/REMED Serveur-win32-${process.arch}/remed-serveur.exe`)
  : join(root, `out/REMED Serveur-darwin-${process.arch}/REMED Serveur.app/Contents/MacOS/remed-serveur`);
const executable = resolve(process.argv[2] || defaultExecutable);
const userData = mkdtempSync(join(tmpdir(), 'remed-electron-smoke-'));
let passed = false;
let completed=false;
const report=resolve(process.env.REMED_SMOKE_REPORT||join(root,'.web-build/mac-smoke.json'));
writeFileSync(report,JSON.stringify({passed:false,at:new Date().toISOString()}));
try {
  for(const restart of [false,true]) {
  passed=false;
  const child = spawn(executable, ['--smoke-test'], {
    env: { ...process.env, REMED_USER_DATA_DIR: userData, REMED_PORT: '3138', REMED_DISABLE_BACKGROUND_JOBS: '1', POSTGRES_PORT: process.env.REMED_TEST_POSTGRES_PORT || '55438', REMED_SMOKE_RESTART: restart?'1':'0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', chunk => {
    process.stdout.write(chunk);
    if (chunk.toString().includes('REMED_SMOKE_TEST_PASSED')) passed = true;
  });
  child.stderr.pipe(process.stderr);
  const timeout = setTimeout(() => child.kill('SIGTERM'), 300_000);
  const code = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', resolve);
  }).finally(() => clearTimeout(timeout));
  if (code !== 0 || !passed) {
    for (const file of ['app.log', 'server.log']) {
      try { console.error(readFileSync(join(userData, 'logs', file), 'utf8').slice(-12000)); } catch {}
    }
    throw new Error(`Packaged smoke test failed (${code}). Logs retained at ${userData}`);
  }
  if(!existsSync(join(userData,'postgresql/cluster/PG_VERSION')))throw Error('PostgreSQL cluster missing');
  if(existsSync(join(userData,'postgresql/cluster/postmaster.pid')))throw Error('PostgreSQL did not shut down cleanly');
  }
  completed=true;
  writeFileSync(report,JSON.stringify({passed:true,platform:process.platform,arch:process.arch,restarts:2,offlineNodeTcp:true,at:new Date().toISOString()},null,2));
} finally {
  if (completed) rmSync(userData, { recursive: true, force: true });
}
