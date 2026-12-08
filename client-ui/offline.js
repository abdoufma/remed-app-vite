'use strict';

const api = window.remedConnect;
const text = document.getElementById('offlineText');
const actions = document.getElementById('actions');
const retry = document.getElementById('retry');
const SHOW_ACTIONS_AFTER_MS = 15000;

function describe(state, reason) {
  const server = state && state.current;
  const where = server ? `« ${server.name} » (${server.port === 3137 ? server.host : `${server.host}:${server.port}`})` : 'le serveur';
  text.textContent = reason === 'other-server'
    ? `L’adresse de ${where} répond maintenant pour un autre serveur. Reconnexion en cours…`
    : `Reconnexion à ${where}… Vérifiez que l’ordinateur serveur est allumé et que REMED Serveur est ouvert.`;
}

const reason = new URLSearchParams(location.search).get('reason');
api.getState().then(state => describe(state, reason));
setTimeout(() => { actions.hidden = false; retry.focus(); }, SHOW_ACTIONS_AFTER_MS);

retry.addEventListener('click', () => {
  retry.disabled = true;
  retry.textContent = 'Vérification…';
  api.retry();
  setTimeout(() => { retry.disabled = false; retry.textContent = 'Réessayer'; }, 3000);
});
document.getElementById('radar').addEventListener('click', () => api.openRadar());
api.onEvent(event => {
  if (event.type === 'offline') api.getState().then(state => describe(state, event.reason));
});
