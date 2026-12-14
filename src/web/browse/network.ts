import { randomBytes } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { createServer, type IncomingHttpHeaders, request } from 'node:http';
import { BlockList, createConnection, isIP, type Socket } from 'node:net';

const excluded = new BlockList();
for (const range of [
  '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16',
  '172.16.0.0/12', '192.0.0.0/24', '192.0.2.0/24', '192.88.99.0/24', '192.168.0.0/16',
  '198.18.0.0/15', '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/3',
]) {
  const [network, prefix] = range.split('/');
  excluded.addSubnet(network, Number(prefix));
}
const globalUnicast = new BlockList();
globalUnicast.addSubnet('2000::', 3, 'ipv6');
excluded.addSubnet('2001::', 23, 'ipv6');
excluded.addSubnet('2001:db8::', 32, 'ipv6');
excluded.addSubnet('2002::', 16, 'ipv6');

export function publicAddress(address: string): boolean {
  if (isIP(address) === 4) return !excluded.check(address);
  return isIP(address) === 6 && globalUnicast.check(address, 'ipv6') && !excluded.check(address, 'ipv6');
}

const resolveAll = (hostname: string) => lookup(hostname, { all: true, order: 'ipv4first' });
export async function resolveTarget(url: URL, allowed: (url: string) => boolean, resolve = resolveAll) {
  const hostname = url.hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!allowed(url.href) || url.username || url.password || !hostname || /(^|\.)(localhost|local)$/i.test(hostname)) {
    throw new Error('Blocked address.');
  }
  const addresses = isIP(hostname) ? [{ address: hostname }] : await resolve(hostname);
  if (!addresses.length || addresses.some(item => !publicAddress(item.address))) throw new Error('Blocked network.');
  return addresses[0].address;
}

// Chromium can automatically follow redirects without invoking a Playwright
// route again. Pin each connection to a validated address before opening it,
// including CONNECT tunnels. TLS stays end-to-end between Chromium and the site.
export async function browserNetwork(allowed: (url: string) => boolean) {
  const password = randomBytes(32).toString('hex');
  const username = 'lobster';
  const auth = 'Basic ' + Buffer.from(username + ':' + password).toString('base64');
  const sockets = new Set<Socket>();
  const server = createServer((req, res) => {
    if (req.headers['proxy-authorization'] !== auth) {
      res.writeHead(407, { 'Proxy-Authenticate': 'Basic realm="browser"' }).end();
      return;
    }
    const url = URL.parse(req.url ?? '');
    if (!url || url.protocol !== 'http:') {
      res.writeHead(403).end();
      return;
    }
    void resolveTarget(url, allowed).then(host => {
      if (res.destroyed) return;
      const headers: IncomingHttpHeaders = { ...req.headers, host: url.host };
      delete headers['proxy-authorization'];
      delete headers['proxy-connection'];
      const upstream = request({
        host, port: url.port || 80, method: req.method, path: url.pathname + url.search, headers, agent: false,
      }, remote => {
        res.writeHead(remote.statusCode ?? 502, remote.headers);
        remote.on('error', () => res.destroy());
        remote.pipe(res);
      });
      upstream.on('error', () => res.destroy());
      res.on('close', () => upstream.destroy());
      req.pipe(upstream);
    }).catch(() => { if (!res.headersSent) res.writeHead(403).end(); });
  });
  server.on('connection', socket => {
    sockets.add(socket);
    socket.on('error', () => socket.destroy());
    socket.once('close', () => sockets.delete(socket));
  });
  server.on('connect', (req, client, head) => {
    if (req.headers['proxy-authorization'] !== auth) {
      client.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="browser"\r\nConnection: close\r\n\r\n');
      return;
    }
    const url = URL.parse('https://' + req.url);
    if (!url) { client.destroy(); return; }
    void resolveTarget(url, allowed).then(host => {
      if (client.destroyed) return;
      const upstream = createConnection({ host, port: Number(url.port || 443) }, () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) upstream.write(head);
        upstream.pipe(client).pipe(upstream);
      });
      client.once('close', () => upstream.destroy());
      upstream.once('error', () => client.destroy());
      upstream.once('close', () => client.destroy());
    }).catch(() => client.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'));
  });
  await new Promise<void>((done, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', done);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Could not listen on loopback.');
  server.unref();
  return {
    proxy: { server: 'http://127.0.0.1:' + address.port, username, password, bypass: '<-loopback>' },
    close() {
      server.close();
      for (const socket of sockets) socket.destroy();
    },
  };
}
