import { app, dialog, Menu, nativeImage, Tray, type BrowserWindow } from 'electron';
import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import { resourceRoot } from '../shared/nativeBridge';

type ServerSettings = { serverId: string; sessionSecret: string; loginItemConfigured?: boolean; firewallDeferredAt?: string };
const settingsPath = () => join(app.getPath('userData'), 'desktop-server.json');

/**
 * Per-installation identity and secrets. The backend now listens on the LAN, so
 * sessions must not be signed with its built-in default secret.
 */
export function readServerSettings(): ServerSettings {
  let settings: Partial<ServerSettings> = {};
  try {
    settings = JSON.parse(readFileSync(settingsPath(), 'utf8')) || {};
  } catch {
    // first launch
  }
  if (typeof settings.serverId === 'string' && settings.serverId && typeof settings.sessionSecret === 'string' && settings.sessionSecret.length >= 32) {
    return settings as ServerSettings;
  }
  const complete: ServerSettings = {
    ...settings,
    serverId: typeof settings.serverId === 'string' && settings.serverId ? settings.serverId : randomUUID(),
    sessionSecret: randomBytes(48).toString('base64url'),
  };
  saveServerSettings(complete);
  return complete;
}

function saveServerSettings(settings: ServerSettings) {
  writeFileSync(settingsPath(), JSON.stringify(settings, null, 2), { mode: 0o600 });
}

export function serverDisplayName() {
  return os.hostname().replace(/\.local$/i, '');
}

/** LAN IPv4 addresses on which workstations can reach this server. */
export function lanAddresses() {
  return Object.entries(os.networkInterfaces())
    .filter(([name]) => !/^(lo|docker|br-|veth|vmnet|vboxnet|utun|awdl|llw|bridge|vEthernet)/i.test(name))
    .flatMap(([, entries]) => entries || [])
    .filter(entry => (entry.family === 'IPv4' || (entry.family as unknown) === 4) && !entry.internal && !entry.address.startsWith('169.254.') && entry.netmask !== '255.255.255.255')
    .map(entry => entry.address);
}

/**
 * Starts with the user session so workstations find the server in the morning.
 * Configured once on the first packaged launch; the tray menu toggles it.
 */
export function configureLoginItemOnce() {
  if (!app.isPackaged) return;
  const settings = readServerSettings();
  if (settings.loginItemConfigured) return;
  setOpenAtLogin(true);
  saveServerSettings({ ...settings, loginItemConfigured: true });
}

function setOpenAtLogin(openAtLogin: boolean) {
  app.setLoginItemSettings(process.platform === 'win32' ? { openAtLogin, args: ['--background'] } : { openAtLogin });
}

export function wasStartedInBackground() {
  if (process.argv.includes('--background')) return true;
  return process.platform === 'darwin' && app.getLoginItemSettings().wasOpenedAtLogin === true;
}

export type DesktopStatus = { connections: number; workstations: number } | null;

export function createServerTray({ port, showWindow, getStatus, quit, allowNetwork }: {
  port: number;
  showWindow: () => void;
  getStatus: () => Promise<DesktopStatus>;
  quit: () => void;
  allowNetwork?: () => void;
}) {
  const icon = nativeImage.createFromPath(join(app.isPackaged ? join(resourceRoot(), 'tray') : join(app.getAppPath(), 'assets', 'tray'), process.platform === 'win32' ? 'server.ico' : 'server.png'));
  if (process.platform === 'darwin') icon.setTemplateImage(false);
  const tray = new Tray(icon);
  tray.setToolTip('REMED Serveur');
  let status: DesktopStatus = null;

  const render = () => {
    const addresses = lanAddresses();
    const workstations = status ? status.workstations : null;
    const menu = Menu.buildFromTemplate([
      { label: 'REMED Serveur — en service', enabled: false },
      ...(addresses.length
        ? addresses.map(address => ({ label: `Adresse réseau : ${address}${port === 3137 ? '' : `:${port}`}`, enabled: false }))
        : [{ label: 'Aucun réseau local', enabled: false }]),
      { label: workstations == null ? 'Postes connectés : …' : `Postes connectés : ${workstations}`, enabled: false },
      { type: 'separator' },
      { label: 'Ouvrir REMED', click: showWindow },
      ...(app.isPackaged
        ? [{ label: 'Démarrer avec l’ordinateur', type: 'checkbox' as const, checked: app.getLoginItemSettings().openAtLogin, click: (item: Electron.MenuItem) => setOpenAtLogin(item.checked) }]
        : []),
      ...(allowNetwork ? [{ label: 'Autoriser l’accès des postes…', click: allowNetwork }] : []),
      { type: 'separator' },
      { label: 'Quitter REMED Serveur', click: quit },
    ]);
    tray.setContextMenu(menu);
    tray.setToolTip(workstations ? `REMED Serveur — ${workstations} poste${workstations > 1 ? 's' : ''} connecté${workstations > 1 ? 's' : ''}` : 'REMED Serveur');
  };
  const refresh = async () => {
    status = await getStatus();
    render();
  };
  render();
  void refresh();
  const timer = setInterval(() => void refresh(), 5000);
  if (process.platform === 'win32') tray.on('double-click', showWindow);
  return { tray, refresh, destroy: () => { clearInterval(timer); tray.destroy(); } };
}

/** Asks before quitting when workstations depend on this server. */
export async function confirmQuit(status: DesktopStatus, window: BrowserWindow | null) {
  const count = status?.workstations || 0;
  if (count === 0) return true;
  const options = {
    type: 'warning' as const,
    buttons: ['Quitter quand même', 'Annuler'],
    defaultId: 1,
    cancelId: 1,
    title: 'Quitter REMED Serveur',
    message: count === 1 ? 'Un poste est connecté à ce serveur.' : `${count} postes sont connectés à ce serveur.`,
    detail: 'Si vous quittez, ils ne pourront plus utiliser REMED jusqu’au prochain démarrage du serveur.',
  };
  const { response } = window && !window.isDestroyed() ? await dialog.showMessageBox(window, options) : await dialog.showMessageBox(options);
  return response === 0;
}

const FIREWALL_RULE = 'REMED Serveur';

function run(file: string, args: string[]) {
  return new Promise<{ code: number; stdout: string }>(resolve => {
    execFile(file, args, { windowsHide: true }, (error, stdout) => resolve({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout: String(stdout) }));
  });
}

const FIREWALL_DEFER_DAYS = 7;

async function hasFirewallRule() {
  const existing = await run('netsh', ['advfirewall', 'firewall', 'show', 'rule', `name=${FIREWALL_RULE}`]);
  return existing.code === 0 && existing.stdout.includes(FIREWALL_RULE);
}

/**
 * Windows blocks inbound connections until a rule exists. Squirrel installs per
 * user without elevation, so the rule is added after the user accepts, through
 * one administrator prompt (UAC). Private and domain networks only. "Plus tard"
 * is remembered for a week; the tray menu offers the prompt again (force).
 */
export async function ensureWindowsFirewallRule(port: number, window: BrowserWindow | null, { force = false } = {}) {
  if (process.platform !== 'win32' || !app.isPackaged) return;
  const show = (options: Electron.MessageBoxOptions) => (window && !window.isDestroyed() ? dialog.showMessageBox(window, options) : dialog.showMessageBox(options));
  if (await hasFirewallRule()) {
    if (force) await show({ type: 'info', title: 'Accès des postes du cabinet', message: 'Les postes du cabinet peuvent déjà se connecter à ce serveur.' });
    return;
  }
  const settings = readServerSettings();
  const deferredAt = settings.firewallDeferredAt ? Date.parse(settings.firewallDeferredAt) : 0;
  if (!force && deferredAt && Date.now() - deferredAt < FIREWALL_DEFER_DAYS * 86_400_000) return;
  const defer = () => saveServerSettings({ ...readServerSettings(), firewallDeferredAt: new Date().toISOString() });
  const { response } = await show({
    type: 'question',
    buttons: ['Autoriser', 'Plus tard'],
    defaultId: 0,
    cancelId: 1,
    title: 'Accès des postes du cabinet',
    message: 'Autoriser les autres postes du cabinet à se connecter à ce serveur ?',
    detail: `Windows va demander l’accord d’un administrateur pour ouvrir le port ${port} sur les réseaux privés. Sans cela, seul cet ordinateur peut utiliser REMED. Vous pourrez aussi le faire plus tard depuis l’icône REMED Serveur de la barre des tâches.`,
  });
  if (response !== 0) return defer();
  const commands = [
    `netsh advfirewall firewall add rule name="${FIREWALL_RULE}" dir=in action=allow protocol=TCP localport=${port} profile=private,domain`,
    `netsh advfirewall firewall add rule name="${FIREWALL_RULE} (decouverte)" dir=in action=allow protocol=UDP localport=5353 profile=private,domain`,
  ].join(' && ');
  // One elevated cmd for both rules: a single UAC prompt.
  const script = `Start-Process -FilePath cmd.exe -ArgumentList '/c ${commands.replace(/'/g, "''")}' -Verb RunAs -Wait -WindowStyle Hidden`;
  await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script]);
  if (await hasFirewallRule()) return;
  defer();
  await show({ type: 'warning', title: 'Pare-feu Windows', message: 'La règle du pare-feu n’a pas été ajoutée.', detail: 'Les autres postes ne pourront pas se connecter tant qu’un administrateur n’aura pas autorisé REMED Serveur. Réessayez depuis l’icône REMED Serveur de la barre des tâches.' });
}
