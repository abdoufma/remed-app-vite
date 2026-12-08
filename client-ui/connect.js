'use strict';

const api = window.remedConnect;
const $ = id => document.getElementById(id);
const els = {
  radar: $('radar'), version: $('version'), notice: $('notice'), title: $('title'), subtitle: $('subtitle'),
  servers: $('servers'), empty: $('empty'), toggle: $('manualToggle'), form: $('manualForm'),
  address: $('address'), submit: $('manualSubmit'), manualError: $('manualError'),
  relaunch: $('relaunch'), relaunchText: $('relaunchText'),
};

const servers = new Map();
let networks = [];
let progress = null;
let rounds = 0;
let lastServer = null;
let scanning = false;

const keyOf = server => server.serverId || server.origin;
const addressOf = server => (server.port === 3137 ? server.host : `${server.host}:${server.port}`);

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

const SERVER_ICON = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="7" rx="2"/><rect x="3" y="13" width="18" height="7" rx="2"/><path d="M7 7.5h.01M7 16.5h.01M11 7.5h6M11 16.5h6"/></svg>';

function showNotice(text) {
  els.notice.hidden = !text;
  els.notice.textContent = text || '';
}

function renderHeading() {
  if (!scanning) return;
  const count = servers.size;
  els.title.textContent = count === 0
    ? 'Recherche du serveur REMED'
    : count === 1 ? 'Serveur REMED trouvé' : `${count} serveurs REMED trouvés`;
  const parts = [];
  parts.push(networks.length ? `Réseau ${networks.map(network => network.label).join(', ')}` : 'Aucun réseau local détecté');
  if (progress && progress.round === 1 && progress.scanned < progress.total) parts.push(`${progress.scanned} / ${progress.total} adresses vérifiées`);
  else if (rounds > 0) parts.push(count ? 'la recherche continue' : 'recherche en continu');
  els.subtitle.textContent = parts.join(' · ');
  els.empty.hidden = !(rounds > 0 && count === 0);
  els.radar.dataset.mode = count ? 'found' : rounds > 0 ? 'idle' : 'scan';
}

function cardFor(server) {
  const key = keyOf(server);
  const card = el('article', 'card');
  card.dataset.key = key;
  const icon = el('div', 'icon');
  icon.innerHTML = SERVER_ICON;
  const meta = el('div', 'meta');
  const name = el('div', 'name', server.name);
  if (lastServer && ((lastServer.serverId && lastServer.serverId === server.serverId) || lastServer.origin === server.origin)) {
    name.append(el('span', 'badge', 'Dernier utilisé'));
  }
  // Machine name and address on their own lines: they never wrap mid-way.
  const details = [];
  if (server.hostname && server.hostname !== server.name) details.push(el('div', 'detail', server.hostname));
  details.push(el('div', 'detail mono', addressOf(server)));
  const error = el('p', 'error');
  error.hidden = true;
  error.setAttribute('role', 'alert');
  meta.append(name, ...details, error);
  const button = el('button', 'primary', 'Se connecter');
  button.type = 'button';
  button.addEventListener('click', () => connect({ origin: server.origin }, button, error, server.name));
  card.append(icon, meta, button);
  return card;
}

function addServer(server) {
  const key = keyOf(server);
  servers.set(key, server);
  const existing = els.servers.querySelector(`[data-key="${CSS.escape(key)}"]`);
  const card = cardFor(server);
  if (existing) existing.replaceWith(card);
  else els.servers.append(card);
  renderHeading();
}

function removeServer(key) {
  servers.delete(key);
  els.servers.querySelector(`[data-key="${CSS.escape(key)}"]`)?.remove();
  renderHeading();
}

function showRelaunch(text) {
  els.relaunchText.textContent = text;
  els.relaunch.hidden = false;
}

async function connect(target, button, errorNode, label) {
  const idleLabel = button.textContent;
  button.disabled = true;
  button.textContent = 'Connexion…';
  errorNode.hidden = true;
  try {
    const result = await api.connect(target);
    if (result.ok) {
      showRelaunch(`Ouverture de REMED${result.server?.name || label ? ` sur ${result.server?.name || label}` : ''}…`);
      return;
    }
    errorNode.textContent = result.error;
    errorNode.hidden = false;
  } catch (error) {
    errorNode.textContent = error.message || String(error);
    errorNode.hidden = false;
  }
  button.disabled = false;
  button.textContent = idleLabel;
}

function startRadar(state) {
  scanning = true;
  const saved = state.lastServer;
  if (state.reason === 'unreachable' && saved) {
    showNotice(`« ${saved.name} » (${addressOf(saved)}) ne répond pas. Recherche d’un autre accès…`);
  } else if (state.reason === 'other-server' && saved) {
    showNotice(`L’adresse ${addressOf(saved)} correspond maintenant à un autre serveur. Recherche de « ${saved.name} »…`);
  } else showNotice('');
  for (const server of state.servers || []) addServer(server);
  renderHeading();
  api.startScan();
}

function render(state) {
  lastServer = state.lastServer;
  if (state.phase === 'checking-saved' && state.pendingServer) {
    scanning = false;
    els.radar.dataset.mode = 'check';
    els.title.textContent = `Connexion à ${state.pendingServer.name}…`;
    els.subtitle.textContent = addressOf(state.pendingServer);
    showNotice('');
    return;
  }
  startRadar(state);
}

api.onEvent(event => {
  switch (event.type) {
    case 'state': render(event.state); break;
    case 'networks': networks = event.networks; renderHeading(); break;
    case 'progress': progress = event; renderHeading(); break;
    case 'round-complete': rounds = event.round; renderHeading(); break;
    case 'server': addServer(event.server); break;
    case 'server-lost': removeServer(event.key); break;
    case 'relaunching': showRelaunch(`Ouverture de REMED sur ${event.server.name}…`); break;
  }
});

els.toggle.addEventListener('click', () => {
  const open = els.form.hidden;
  els.form.hidden = !open;
  els.toggle.setAttribute('aria-expanded', String(open));
  if (open) els.address.focus();
});
els.form.addEventListener('submit', event => {
  event.preventDefault();
  const address = els.address.value.trim();
  if (!address) {
    els.manualError.textContent = 'Saisissez l’adresse IP du serveur.';
    els.manualError.hidden = false;
    els.address.focus();
    return;
  }
  void connect({ address }, els.submit, els.manualError, address);
});
els.address.addEventListener('keydown', event => {
  if (event.key === 'Escape') {
    els.form.hidden = true;
    els.toggle.setAttribute('aria-expanded', 'false');
    els.toggle.focus();
  }
});
els.address.addEventListener('input', () => { els.manualError.hidden = true; });

if (api.info?.version) els.version.textContent = `REMED ${api.info.version}`;
api.getState().then(render);
