/**
 * The sandboxes' only way out (docs/coding-agents.md).
 *
 * The sandbox network is `internal`: a container on it has no route anywhere
 * but its neighbours. An agent still needs the internet — npm, PyPI, git, its
 * own model API — so this is an HTTP proxy on both networks, and every
 * sandbox has HTTP(S)_PROXY pointing here. It forwards only to **public**
 * addresses: a name is resolved once, here, and refused if any address it
 * resolves to is private, loopback, link-local or otherwise not the internet;
 * the connection then goes to the address that was checked, so a DNS answer
 * that changes between the check and the connect cannot slip one through.
 *
 * Without it, a sandbox reached the host's published ports through the
 * bridge gateway — the dev Postgres on 5434 answered.
 *
 * A separate container from the sandboxer on purpose: this parses whatever
 * the sandboxes send, and the process doing that must not hold the Docker
 * socket. No dependencies.
 */

import { createServer, request as httpRequest } from 'node:http';
import { connect } from 'node:net';
import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';

const PORT = Number(process.env.PORT ?? 3128);
/** Ports a sandbox may reach: web, and git's own protocol for the odd clone that insists. */
const PORTS = new Set((process.env.EGRESS_PORTS ?? '80,443,9418').split(',').map((port) => Number(port.trim())));

const blocked = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
]) {
  blocked.addSubnet(network, prefix, 'ipv4');
}
for (const [network, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
  ['64:ff9b::', 96],
]) {
  blocked.addSubnet(network, prefix, 'ipv6');
}

/**
 * IPv4-mapped IPv6 (`::ffff:10.0.0.1`) is judged as the IPv4 address it
 * carries. It is unwrapped here rather than blocked as a /96, because a
 * BlockList checks an IPv4 address against mapped IPv6 rules as well — a
 * `::ffff:0:0/96` rule refused every IPv4 address on the internet.
 */
export function isPublic(address) {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  const plain = mapped ? mapped[1] : address;
  const family = isIP(plain);
  if (family === 0) return false;
  return !blocked.check(plain, family === 6 ? 'ipv6' : 'ipv4');
}

/** The one address to connect to, or a reason it may not be reached. */
export async function resolvePublic(host, port) {
  if (!PORTS.has(port)) return { error: `port ${port} is not allowed` };
  const name = host.replace(/^\[|\]$/g, '');
  const addresses = isIP(name) ? [{ address: name }] : await lookup(name, { all: true }).catch(() => []);
  if (addresses.length === 0) return { error: `${name} does not resolve` };
  // Every answer must be public: a name that resolves to one public and one
  // private address is a rebinding attempt as often as it is an accident.
  const refused = addresses.find((entry) => !isPublic(entry.address));
  if (refused) return { error: `${name} resolves to ${refused.address}, which is not a public address` };
  return { address: addresses[0].address };
}

function deny(res, status, message) {
  res.writeHead(status, { 'content-type': 'text/plain' });
  res.end(`${message}\n`);
}

const server = createServer(async (req, res) => {
  req.on('error', () => res.destroy());
  // Plain HTTP through the proxy: an absolute URL in the request line.
  let target;
  try {
    target = new URL(req.url ?? '');
  } catch {
    return deny(res, 400, 'This is a proxy; send an absolute URL.');
  }
  if (target.protocol !== 'http:') return deny(res, 400, 'Only http:// is proxied directly; use CONNECT for https.');
  const port = Number(target.port || 80);
  const resolved = await resolvePublic(target.hostname, port);
  if (resolved.error) return deny(res, 403, `Refused: ${resolved.error}`);
  const headers = { ...req.headers };
  delete headers['proxy-connection'];
  delete headers['proxy-authorization'];
  const upstream = httpRequest(
    { host: resolved.address, port, path: `${target.pathname}${target.search}`, method: req.method, headers: { ...headers, host: target.host }, servername: target.hostname },
    (answer) => {
      res.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.pipe(res);
    },
  );
  upstream.on('error', (error) => (res.headersSent ? res.destroy() : deny(res, 502, `Upstream failed: ${error.message}`)));
  req.pipe(upstream);
});

// HTTPS (and anything else tunnelled): CONNECT host:port.
server.on('connect', async (req, socket, head) => {
  // Attached before anything is awaited: a client that hangs up during the
  // lookup otherwise throws on a socket nobody is listening to, and the
  // process — every sandbox's only way out — dies with it.
  socket.on('error', () => socket.destroy());
  const [host, rawPort] = String(req.url ?? '').split(/:(?=\d+$)/);
  const port = Number(rawPort ?? 443);
  const resolved = await resolvePublic(host ?? '', port);
  if (resolved.error) {
    socket.end(`HTTP/1.1 403 Forbidden\r\ncontent-type: text/plain\r\n\r\nRefused: ${resolved.error}\n`);
    return;
  }
  const upstream = connect(port, resolved.address, () => {
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head.length) upstream.write(head);
    upstream.pipe(socket);
    socket.pipe(upstream);
  });
  upstream.on('error', () => socket.destroy());
  socket.on('close', () => upstream.destroy());
});

server.on('clientError', (_error, socket) => socket.destroy());

if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) {
  // One bad connection must never take down every sandbox's way out.
  process.on('uncaughtException', (error) => console.error(`egress: ${error.message}`));
  server.listen(PORT, () => console.log(`sandbox egress proxy on :${PORT}, ports ${[...PORTS].join(',')}`));
}
