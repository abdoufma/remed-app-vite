// End-to-end check of REMED Serveur + REMED Client on this machine's LAN
// address, with the packaged apps (macOS). Isolated data directories; nothing
// touches the real installations.
//   bun scripts/e2e-lan.mjs [--print=<printer>]
// Steps: first-run discovery, connection (+ relaunch for the secure-context
// exception), native bridge, reconnection overlay, direct reopen, saved server
// unreachable at startup then back, manual address entry.
import { spawn, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { connect, listTargets, waitFor, waitForTarget } from './cdp.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const windows = process.platform === 'win32';
const serverExe = windows
  ? join(root, `out/REMED Serveur-win32-${process.arch}/remed-serveur.exe`)
  : join(root, `out/REMED Serveur-darwin-${process.arch}/REMED Serveur.app/Contents/MacOS/remed-serveur`);
const clientExe = windows
  ? join(root, `out/client/REMED-win32-${process.arch}/remed.exe`)
  : join(root, `out/client/REMED-darwin-${process.arch}/REMED.app/Contents/MacOS/remed`);
const printer = process.argv.find(arg => arg.startsWith('--print='))?.slice(8);
const lan = Object.entries(os.networkInterfaces())
  .filter(([name]) => !/^(lo|utun|awdl|llw|bridge|vEthernet|docker|veth|vmnet|vboxnet)/i.test(name))
  .flatMap(([, entries]) => entries || [])
  .find(entry => entry.family === 'IPv4' && !entry.internal && !entry.address.startsWith('169.254.') && entry.netmask !== '255.255.255.255')?.address;
if (!lan) throw new Error('No LAN IPv4 address');
const origin = `http://${lan}:3137`;
const work = mkdtempSync(join(os.tmpdir(), 'remed-e2e-'));
const artifacts = join(root, 'logs/e2e');
mkdirSync(artifacts, { recursive: true });
const SERVER_PORT = 9341;
const CLIENT_PORT = 9342;
const results = [];
let server = null;
let client = null;

function step(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) throw new Error(`${name} failed: ${detail}`);
}

async function identity() {
  try {
    const response = await fetch(`${origin}/api/desktop/identity`, { signal: AbortSignal.timeout(1500) });
    return response.ok ? response.json() : null;
  } catch {
    return null;
  }
}

function launch(exe, args, env, logName) {
  const child = spawn(exe, args, { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  const log = join(work, `${logName}.log`);
  child.stdout.on('data', chunk => writeFileSync(log, chunk, { flag: 'a' }));
  child.stderr.on('data', chunk => writeFileSync(log, chunk, { flag: 'a' }));
  return child;
}

async function startServer() {
  const started = Date.now();
  server = launch(serverExe, [`--remote-debugging-port=${SERVER_PORT}`], {
    REMED_USER_DATA_DIR: join(work, 'server'),
    POSTGRES_PORT: '55439',
    REMED_DISABLE_BACKGROUND_JOBS: '1',
    REMED_SERVER_NAME: 'Accueil (essai)',
  }, 'server');
  const info = await waitFor(identity, 180000, 500);
  return { info, ms: Date.now() - started };
}

// Print queue of one printer, as job ids.
function printJobs(name) {
  if (windows) {
    const out = execFileSync('powershell.exe', ['-NoProfile', '-Command', `Get-PrintJob -PrinterName '${name}' | ForEach-Object { $_.Id }`]).toString();
    return out.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  }
  return execFileSync('lpstat', ['-o', name]).toString().split('\n').filter(Boolean).map(line => line.split(/\s+/)[0]);
}
function cancelJob(name, id) {
  if (windows) execFileSync('powershell.exe', ['-NoProfile', '-Command', `Remove-PrintJob -PrinterName '${name}' -ID ${id}`]);
  else execFileSync('cancel', [id]);
}

async function stopServer() {
  if (!server) return;
  const child = server;
  server = null;
  const exited = new Promise(resolve => child.once('exit', resolve));
  // Windows has no SIGTERM: the second instance asks the running one to quit cleanly.
  if (windows) spawn(serverExe, ['--quit'], { env: { ...process.env, REMED_USER_DATA_DIR: join(work, 'server') }, stdio: 'ignore' });
  else child.kill('SIGTERM');
  await Promise.race([exited, new Promise(resolve => setTimeout(resolve, 40000))]);
  await waitFor(async () => !(await identity()), 10000);
}

function startClient() {
  client = launch(clientExe, [`--remote-debugging-port=${CLIENT_PORT}`], { REMED_USER_DATA_DIR: join(work, 'client') }, 'client');
}

async function stopClient() {
  try {
    if (windows) execFileSync('taskkill', ['/F', '/T', '/IM', 'remed.exe'], { stdio: 'ignore' });
    else execFileSync('pkill', ['-f', `remed --remote-debugging-port=${CLIENT_PORT}`]);
  } catch { /* none left */ }
  client = null;
  await new Promise(resolve => setTimeout(resolve, 1200));
}

const page = async predicate => connect(await waitForTarget(CLIENT_PORT, predicate, 40000));
// The client may relaunch or navigate right after a click: keep reconnecting
// until a page is really showing REMED from the server.
async function remedPage(timeoutMs = 40000) {
  return waitFor(async () => {
    const view = await page(isRemed);
    try {
      if (await view.evaluate('location.href.startsWith(' + JSON.stringify(origin + '/') + ') && document.readyState !== "loading"')) return view;
    } catch { /* target closed while navigating */ }
    view.close();
    return null;
  }, timeoutMs, 500);
}
const isConnect = target => target.url.includes('/client-ui/connect.html');
const isRemed = target => target.url.startsWith(`${origin}/`);
const isOverlay = target => target.url.includes('/client-ui/offline.html');

// An interrupted run can leave its apps and their PostgreSQL running (pg_ctl
// detaches it), holding the ports the next run needs. Stop only test leftovers.
function cleanLeftovers() {
  const pgCtl = windows
    ? join(root, `out/REMED Serveur-win32-${process.arch}/resources/backend/node_modules/@embedded-postgres/windows-x64/native/bin/pg_ctl.exe`)
    : join(root, `out/REMED Serveur-darwin-${process.arch}/REMED Serveur.app/Contents/Resources/backend/node_modules/@embedded-postgres/darwin-${process.arch}/native/bin/pg_ctl`);
  const commands = windows
    ? execFileSync('powershell.exe', ['-NoProfile', '-Command', "Get-CimInstance Win32_Process -Filter \"Name='postgres.exe'\" | ForEach-Object { $_.CommandLine }"]).toString()
    : execFileSync('ps', ['-axo', 'command']).toString();
  for (const line of commands.split(/\r?\n/)) {
    const match = line.match(/postgres(?:\.exe)?"? .*-D "?([^"]*remed-e2e-[^" ]*)"?/);
    if (match) try { execFileSync(pgCtl, ['stop', '-D', match[1], '-m', 'fast', '-w']); } catch { /* already stopping */ }
  }
  try {
    if (windows) execFileSync('taskkill', ['/F', '/T', '/IM', 'remed-serveur.exe'], { stdio: 'ignore' });
    else execFileSync('pkill', ['-f', `remed-serveur --remote-debugging-port=${SERVER_PORT}`]);
  } catch { /* none left */ }
}

try {
  cleanLeftovers();
  await stopClient(); // a client left by an interrupted run would hold the debugging port
  const boot = await startServer();
  step('REMED Serveur answers on the LAN', boot.info?.product === 'remed', `${origin} « ${boot.info?.name} » in ${(boot.ms / 1000).toFixed(1)} s`);

  // 1. First launch: straight to the radar, server found.
  const launchedAt = Date.now();
  startClient();
  let view = await page(isConnect);
  const found = await waitFor(() => view.evaluate(`[...document.querySelectorAll('.card')].map(card => card.innerText)`).then(cards => cards.length && cards), 20000);
  step('First launch opens the radar and finds the server', found.some(text => text.includes('Accueil (essai)') && text.includes(lan)), `${((Date.now() - launchedAt) / 1000).toFixed(1)} s from launch: ${found.join(' | ').replace(/\n/g, ' ')}`);
  writeFileSync(join(artifacts, 'radar.png'), await view.screenshot());

  // 2. Connect: the client relaunches once to grant the secure context, then opens REMED.
  await view.evaluate(`setTimeout(() => document.querySelector('.card button').click(), 50)`).catch(() => undefined);
  view.close();
  view = await remedPage();
  const context = await waitFor(() => view.evaluate(`({ secure: window.isSecureContext, media: !!navigator.mediaDevices?.getUserMedia, printer: typeof window.electronPrinter?.printHtml, flavor: window.remedDesktop?.flavor, url: location.href })`).then(value => value.secure !== undefined && value), 20000);
  step('REMED opens from the server in a secure context', context.secure && context.media && context.printer === 'function' && context.flavor === 'client', JSON.stringify(context));
  const store = JSON.parse(readFileSync(join(work, 'client/client.json'), 'utf8'));
  step('The server is remembered', store.lastServer?.origin === origin && store.lastServer.serverId === boot.info.serverId, `${store.lastServer?.name} ${store.lastServer?.origin}`);
  await new Promise(resolve => setTimeout(resolve, 1500));
  writeFileSync(join(artifacts, 'client-remed.png'), await view.screenshot());

  // 3. Native printing bridge.
  const printers = await view.evaluate(`window.electronPrinter.getPrinters()`);
  step('The page lists the workstation printers', Array.isArray(printers), printers.map(item => item.name).join(', ') || 'none');
  if (printer) {
    const before = printJobs(printer);
    await view.evaluate(`window.electronPrinter.printHtml({ printerName: ${JSON.stringify(printer)}, html: '<!doctype html><title>Essai REMED</title><h1>Essai impression silencieuse</h1>', options: { copies: 1, units: 'mm', size: { width: 148, height: 210 } } })`);
    const queued = await waitFor(() => { const jobs = printJobs(printer).filter(id => !before.includes(id)); return jobs.length ? jobs : null; }, 10000).catch(() => []);
    for (const id of queued) cancelJob(printer, id);
    step('Silent printing reaches the named printer queue (job cancelled)', queued.length === 1, queued.length ? `job ${queued.join(', ')} on ${printer}` : 'no job');
  }

  // 4. Server stops: reconnection overlay; server back: overlay leaves.
  const stoppedAt = Date.now();
  await stopServer();
  const overlay = await waitForTarget(CLIENT_PORT, isOverlay, 20000);
  step('The reconnection overlay appears when the server stops', Boolean(overlay), `${((Date.now() - stoppedAt) / 1000).toFixed(1)} s after stop`);
  const overlayPage = await connect(overlay);
  writeFileSync(join(artifacts, 'offline-overlay.png'), await overlayPage.screenshot());
  overlayPage.close();
  const restart = await startServer();
  await waitFor(async () => !(await listTargets(CLIENT_PORT)).some(isOverlay), 30000);
  step('The overlay leaves when the server is back', true, `server restarted in ${(restart.ms / 1000).toFixed(1)} s`);
  view.close();

  // 5. Next launch: straight into REMED.
  await stopClient();
  const reopenAt = Date.now();
  startClient();
  view = await remedPage();
  step('Next launch opens REMED directly', true, `${((Date.now() - reopenAt) / 1000).toFixed(1)} s`);
  view.close();

  // 6. Saved server unreachable at launch: radar with a notice; automatic reconnection when it is back.
  await stopClient();
  await stopServer();
  startClient();
  view = await page(isConnect);
  const notice = await waitFor(() => view.evaluate(`!document.getElementById('notice').hidden && document.getElementById('notice').textContent`), 15000);
  step('Unreachable saved server: radar with a notice', notice.includes('ne répond pas'), notice);
  writeFileSync(join(artifacts, 'radar-unreachable.png'), await view.screenshot());

  // Manual entry while the server is down: clear error.
  await view.evaluate(`document.getElementById('manualToggle').click()`);
  const focused = await view.evaluate(`document.activeElement?.id`);
  await view.evaluate(`document.getElementById('address').value = ${JSON.stringify(lan)}; document.getElementById('manualForm').requestSubmit()`);
  const manualError = await waitFor(() => view.evaluate(`!document.getElementById('manualError').hidden && document.getElementById('manualError').textContent`), 10000);
  step('Manual entry focuses the field and explains a failed connection', focused === 'address' && manualError.includes('Aucun serveur REMED'), manualError);
  writeFileSync(join(artifacts, 'manual-error.png'), await view.screenshot());
  view.close();
  const backAt = Date.now();
  await startServer();
  view = await remedPage();
  step('The client reconnects by itself when its server is back', true, `${((Date.now() - backAt) / 1000).toFixed(1)} s after server start`);

  // 7. Change server from the page, then connect by typing the address.
  await view.evaluate(`window.remedDesktop.changeServer()`);
  view.close();
  view = await page(isConnect);
  await waitFor(() => view.evaluate(`document.querySelectorAll('.card').length > 0`), 20000);
  // Submitting navigates the page to REMED, which may end this evaluation early.
  await view.evaluate(`document.getElementById('manualToggle').click(); document.getElementById('address').value = ${JSON.stringify(lan + ':3137')}; setTimeout(() => document.getElementById('manualForm').requestSubmit(), 50)`).catch(() => undefined);
  view.close();
  view = await remedPage();
  step('Manual address connects (known origin: no relaunch)', true);
  view.close();
} finally {
  await stopClient();
  await stopServer().catch(() => undefined);
  writeFileSync(join(artifacts, 'results.json'), JSON.stringify({ at: new Date().toISOString(), lan, results }, null, 2));
  const failed = results.some(result => !result.ok) || !results.length;
  console.log(`Logs: ${work}`);
  if (!failed && !process.env.REMED_E2E_KEEP) rmSync(work, { recursive: true, force: true });
}
