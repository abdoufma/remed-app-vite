import { app } from 'electron';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { ServerInfo } from '../shared/identity';

export type SavedServer = Pick<ServerInfo, 'serverId' | 'name' | 'hostname' | 'host' | 'port' | 'origin'> & { connectedAt: string };

export type ClientStore = {
  version: 1;
  lastServer: SavedServer | null;
  /** Origins granted the secure-context exception at startup (most recent first). */
  trustedOrigins: string[];
};

const MAX_TRUSTED_ORIGINS = 20;
const storePath = () => join(app.getPath('userData'), 'client.json');

export function readStore(): ClientStore {
  try {
    const raw = JSON.parse(readFileSync(storePath(), 'utf8'));
    return {
      version: 1,
      lastServer: raw?.lastServer?.origin ? raw.lastServer : null,
      trustedOrigins: Array.isArray(raw?.trustedOrigins) ? raw.trustedOrigins.filter((origin: unknown) => typeof origin === 'string') : [],
    };
  } catch {
    return { version: 1, lastServer: null, trustedOrigins: [] };
  }
}

export function writeStore(store: ClientStore) {
  const path = storePath();
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.tmp`;
  writeFileSync(temporary, JSON.stringify(store, null, 2));
  renameSync(temporary, path);
}

export function rememberServer(store: ClientStore, server: ServerInfo): ClientStore {
  const lastServer: SavedServer = {
    serverId: server.serverId,
    name: server.name,
    hostname: server.hostname,
    host: server.host,
    port: server.port,
    origin: server.origin,
    connectedAt: new Date().toISOString(),
  };
  const trustedOrigins = [server.origin, ...store.trustedOrigins.filter(origin => origin !== server.origin)].slice(0, MAX_TRUSTED_ORIGINS);
  return { version: 1, lastServer, trustedOrigins };
}
