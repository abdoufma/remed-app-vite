import os from 'node:os';
import { Bonjour, type Browser } from 'bonjour-service';
import { DEFAULT_PORT, probeServer, type ServerInfo } from './identity';

export const MDNS_SERVICE_TYPE = 'remed';

export type LocalNetwork = { interfaceName: string; address: string; prefix: number; label: string; hosts: string[] };

const VIRTUAL_INTERFACE = /^(lo|docker|br-|veth|vmnet|vboxnet|utun|awdl|llw|bridge|gif|stf|anpi|ap\d|vEthernet|VirtualBox|VMware|Hyper-V|Tailscale|ZeroTier|tun|tap)/i;

function ipToInt(ip: string) {
  return ip.split('.').reduce((value, part) => ((value << 8) | Number(part)) >>> 0, 0);
}
function intToIp(value: number) {
  return [24, 16, 8, 0].map(shift => (value >>> shift) & 255).join('.');
}
function prefixFromNetmask(netmask: string) {
  return ipToInt(netmask).toString(2).replace(/0+$/, '').length;
}

/**
 * IPv4 networks worth scanning. Large networks (/16, /8) are limited to the
 * client's own /24: that is where a cabinet's server sits in practice, and the
 * manual address field covers the rest.
 */
export function localNetworks(interfaces = os.networkInterfaces()): LocalNetwork[] {
  const networks: LocalNetwork[] = [];
  const seen = new Set<string>();
  for (const [interfaceName, entries] of Object.entries(interfaces)) {
    if (VIRTUAL_INTERFACE.test(interfaceName)) continue;
    for (const entry of entries || []) {
      if ((entry.family !== 'IPv4' && (entry.family as unknown) !== 4) || entry.internal) continue;
      if (entry.address.startsWith('169.254.')) continue;
      const declared = prefixFromNetmask(entry.netmask);
      if (declared >= 31) continue; // point-to-point links (VPN)
      const prefix = Math.max(declared, 24);
      const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
      const base = (ipToInt(entry.address) & mask) >>> 0;
      const label = `${intToIp(base)}/${prefix}`;
      if (seen.has(label)) continue;
      seen.add(label);
      const size = 2 ** (32 - prefix);
      const own = entry.address;
      const hosts = [own];
      for (let offset = 1; offset < size - 1; offset++) {
        const host = intToIp(base + offset);
        if (host !== own) hosts.push(host);
      }
      networks.push({ interfaceName, address: own, prefix, label, hosts });
    }
  }
  return networks;
}

export type DiscoveryEvent =
  | { type: 'networks'; networks: { label: string; address: string; interfaceName: string }[] }
  | { type: 'progress'; scanned: number; total: number; round: number }
  | { type: 'server'; server: ServerInfo; via: 'mdns' | 'scan' }
  | { type: 'server-lost'; key: string }
  | { type: 'round-complete'; round: number };

export function serverKey(server: Pick<ServerInfo, 'serverId' | 'origin'>) {
  return server.serverId || server.origin;
}

type DiscoveryOptions = {
  onEvent: (event: DiscoveryEvent) => void;
  ports?: number[];
  concurrency?: number;
  timeoutMs?: number;
  roundIntervalMs?: number;
  networks?: LocalNetwork[];
  useMdns?: boolean;
};

/**
 * Finds REMED servers by mDNS announcement and by probing every address of the
 * local networks in parallel. Runs in rounds until stopped; a server missing from
 * two consecutive rounds is reported lost.
 */
export function startDiscovery({
  onEvent,
  ports = [DEFAULT_PORT],
  concurrency = 64,
  timeoutMs = 900,
  roundIntervalMs = 8000,
  networks = localNetworks(),
  useMdns = true,
}: DiscoveryOptions) {
  let stopped = false;
  let round = 0;
  const lastSeen = new Map<string, number>();
  const known = new Map<string, ServerInfo>();
  let bonjour: Bonjour | null = null;
  let browser: Browser | null = null;
  let timer: NodeJS.Timeout | null = null;

  const report = (server: ServerInfo, via: 'mdns' | 'scan') => {
    if (stopped) return;
    const key = serverKey(server);
    lastSeen.set(key, round);
    const previous = known.get(key);
    if (previous && previous.origin === server.origin && previous.name === server.name) return;
    // A server reachable on several addresses keeps the first one found.
    if (previous && previous.origin !== server.origin) return;
    known.set(key, server);
    onEvent({ type: 'server', server, via });
  };

  onEvent({ type: 'networks', networks: networks.map(({ label, address, interfaceName }) => ({ label, address, interfaceName })) });

  if (useMdns) {
    try {
      bonjour = new Bonjour({}, () => undefined);
      browser = bonjour.find({ type: MDNS_SERVICE_TYPE }, service => {
        const addresses = (service.addresses || []).filter(address => /^\d+\.\d+\.\d+\.\d+$/.test(address));
        for (const address of addresses) {
          void probeServer(address, service.port, 1500).then(info => info && report(info, 'mdns'));
        }
      });
    } catch {
      bonjour = null; // multicast unavailable: the scan still runs
    }
  }

  async function scanRound() {
    round++;
    const targets = networks.flatMap(network => network.hosts).flatMap(host => ports.map(port => ({ host, port })));
    let index = 0;
    let scanned = 0;
    let lastProgress = 0;
    const worker = async () => {
      while (!stopped && index < targets.length) {
        const { host, port } = targets[index++];
        const info = await probeServer(host, port, timeoutMs);
        scanned++;
        if (info) report(info, 'scan');
        const now = Date.now();
        if (now - lastProgress > 120 || scanned === targets.length) {
          lastProgress = now;
          if (!stopped) onEvent({ type: 'progress', scanned, total: targets.length, round });
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, targets.length) }, worker));
    if (stopped) return;
    for (const [key, seenRound] of lastSeen) {
      if (round - seenRound >= 2) {
        lastSeen.delete(key);
        known.delete(key);
        onEvent({ type: 'server-lost', key });
      }
    }
    onEvent({ type: 'round-complete', round });
    timer = setTimeout(() => {
      browser?.update();
      void scanRound();
    }, roundIntervalMs);
  }

  void scanRound();

  return {
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      try {
        browser?.stop();
        bonjour?.destroy();
      } catch {
        // already closed
      }
    },
  };
}

export function mdnsHostFor(serverId: string) {
  return `remed-${serverId.replace(/[^a-z0-9]/gi, '').slice(0, 12).toLowerCase() || 'serveur'}.local`;
}

/** Announces this REMED Serveur on the local network. */
export function publishServer({ port, serverId, name }: { port: number; serverId: string; name: string }) {
  try {
    const bonjour = new Bonjour({}, () => undefined);
    bonjour.publish({
      name: `REMED ${name}`.slice(0, 60),
      type: MDNS_SERVICE_TYPE,
      port,
      // Never the machine's own name: macOS and Windows already answer for
      // <hostname>.local, and a second responder makes the OS rename the computer
      // ("MacBook-2.local" -> "MacBook-3.local"), as seen on 18 Nov 2026.
      host: mdnsHostFor(serverId),
      txt: { id: serverId, v: '1' },
    });
    return () => {
      try {
        bonjour.unpublishAll(() => bonjour.destroy());
      } catch {
        // already closed
      }
    };
  } catch {
    return () => undefined;
  }
}
