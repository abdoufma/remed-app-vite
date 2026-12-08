import { afterEach, describe, expect, test } from 'bun:test';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { needsSecureOriginException, parseServerAddress, probeServer } from '../src/shared/identity';
import { localNetworks, startDiscovery, type DiscoveryEvent } from '../src/shared/discovery';
import { toElectronPrintOptions } from '../src/shared/printOptions';

const servers: http.Server[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
});

async function serve(handler: http.RequestListener) {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
}

const identity = (serverId: string, name = 'Accueil'): http.RequestListener => (req, res) => {
  if (req.url === '/api/desktop/identity') {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ product: 'remed', role: 'server', protocol: 1, serverId, name, hostname: 'PC-ACCUEIL', version: '1.1.0' }));
  } else {
    res.statusCode = 404;
    res.end();
  }
};

describe('server addresses', () => {
  test('accepts IPs, ports, URLs and host names', () => {
    expect(parseServerAddress('192.168.1.10')).toEqual({ host: '192.168.1.10', port: 3137 });
    expect(parseServerAddress(' 192.168.1.10:3200 ')).toEqual({ host: '192.168.1.10', port: 3200 });
    expect(parseServerAddress('http://serveur-accueil.local:3137/login')).toEqual({ host: 'serveur-accueil.local', port: 3137 });
    expect(parseServerAddress('PC-ACCUEIL')).toEqual({ host: 'pc-accueil', port: 3137 });
  });
  test('rejects incomplete or foreign addresses', () => {
    for (const value of ['', '192.168.1', '192.168.1.300', 'https://192.168.1.10', '192.168.1.10:99999', 'a b']) {
      expect(parseServerAddress(value)).toBeNull();
    }
  });
  test('only non-loopback http origins need the secure-context exception', () => {
    expect(needsSecureOriginException('http://192.168.1.10:3137')).toBe(true);
    expect(needsSecureOriginException('http://serveur.local:3137')).toBe(true);
    expect(needsSecureOriginException('http://127.0.0.1:3137')).toBe(false);
    expect(needsSecureOriginException('http://localhost:3137')).toBe(false);
  });
});

describe('local networks', () => {
  const entry = (address: string, netmask: string, internal = false) => ({ address, netmask, family: 'IPv4', internal, mac: '', cidr: null }) as never;
  test('scans each LAN once, own address first, and skips VPN, loopback and link-local', () => {
    const networks = localNetworks({
      en0: [entry('192.168.1.23', '255.255.255.0')],
      en1: [entry('192.168.1.40', '255.255.255.0')],
      lo0: [entry('127.0.0.1', '255.0.0.0', true)],
      utun4: [entry('100.86.191.104', '255.255.255.255')],
      en5: [entry('169.254.10.2', '255.255.0.0')],
      eth1: [entry('10.20.30.40', '255.255.0.0')],
    });
    expect(networks.map(network => network.label)).toEqual(['192.168.1.0/24', '10.20.30.0/24']);
    expect(networks[0].hosts[0]).toBe('192.168.1.23');
    expect(networks[0].hosts).toHaveLength(254);
    expect(networks[0].hosts).not.toContain('192.168.1.0');
    expect(networks[0].hosts).not.toContain('192.168.1.255');
    expect(networks[1].hosts).toHaveLength(254); // a /16 is limited to the client's own /24
  });
});

describe('identity probe', () => {
  test('recognises a REMED server and ignores other web servers', async () => {
    const remed = await serve(identity('srv-1'));
    const other = await serve((_req, res) => res.end('<html>router</html>'));
    expect(await probeServer('127.0.0.1', remed, 1000)).toMatchObject({ serverId: 'srv-1', name: 'Accueil', hostname: 'PC-ACCUEIL', origin: `http://127.0.0.1:${remed}` });
    expect(await probeServer('127.0.0.1', other, 1000)).toBeNull();
  });
  test('accepts an older REMED server by its version file only when asked to', async () => {
    const legacy = await serve((req, res) => {
      if (req.url === '/public/version.txt') res.end('1.0.6\n');
      else { res.statusCode = 404; res.end(); }
    });
    expect(await probeServer('127.0.0.1', legacy, 1000)).toBeNull();
    expect(await probeServer('127.0.0.1', legacy, 1000, { allowLegacy: true })).toMatchObject({ serverId: null, version: '1.0.6' });
  });
  test('gives up on a silent host within the timeout', async () => {
    const silent = await serve(() => undefined);
    const started = Date.now();
    expect(await probeServer('127.0.0.1', silent, 300)).toBeNull();
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

describe('discovery', () => {
  test('finds every server in parallel and reports one that disappears', async () => {
    const first = await serve(identity('srv-1', 'Accueil'));
    const second = await serve(identity('srv-2', 'Consultation'));
    const events: DiscoveryEvent[] = [];
    const discovery = startDiscovery({
      onEvent: event => events.push(event),
      networks: [{ interfaceName: 'test', address: '127.0.0.1', prefix: 32, label: '127.0.0.1/32', hosts: ['127.0.0.1'] }],
      ports: [first, second, 1],
      roundIntervalMs: 50,
      useMdns: false,
    });
    try {
      await waitFor(() => events.filter(event => event.type === 'server').length === 2);
      const found = events.flatMap(event => (event.type === 'server' ? [event.server.name] : [])).sort();
      expect(found).toEqual(['Accueil', 'Consultation']);
      servers[1].close();
      servers[1].closeAllConnections();
      await waitFor(() => events.some(event => event.type === 'server-lost' && event.key === 'srv-2'), 5000);
    } finally {
      discovery.stop();
    }
  });
});

describe('print options', () => {
  test('maps the stored QZ settings to Chromium print settings', () => {
    expect(toElectronPrintOptions('Zebra_ZD220', {
      units: 'mm',
      copies: 2,
      orientation: 'landscape',
      colorType: 'blackwhite',
      duplex: 'long-edge',
      margins: { top: 10, right: 5, bottom: 10, left: 5 },
      size: { width: 50, height: 25 },
    })).toEqual({
      silent: true,
      printBackground: true,
      deviceName: 'Zebra_ZD220',
      copies: 2,
      landscape: true,
      color: false,
      duplexMode: 'longEdge',
      margins: { marginType: 'custom', top: 38, right: 19, bottom: 38, left: 19 },
      pageSize: { width: 50000, height: 25000 },
    });
  });
  test('prints silently on the default printer when none is configured', () => {
    expect(toElectronPrintOptions(null)).toEqual({ silent: true, printBackground: true });
  });
});

async function waitFor(condition: () => boolean, timeoutMs = 3000) {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > timeoutMs) throw new Error('Timed out waiting for condition');
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

describe('mDNS announcement', () => {
  test('never claims the computer host name', async () => {
    const { mdnsHostFor } = await import('../src/shared/discovery');
    const os = await import('node:os');
    const host = mdnsHostFor('3f2a9c1e-7b4d-4e8a-9f00-123456789abc');
    expect(host).toBe('remed-3f2a9c1e7b4d.local');
    expect(host.replace(/\.local$/, '')).not.toBe(os.hostname().replace(/\.local$/, ''));
  });
});
