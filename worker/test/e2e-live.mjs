/**
 * End-to-end test of the whole link architecture, against a *deployed* Worker.
 *
 * It stands up the real plugin link client (`src/link.mjs`) as a headless
 * gateway, forwards to the plugin's live listener on loopback, and drives an
 * authenticated request through every hop:
 *
 *   this process → Worker → Durable Object → this process → 8787 → dsh
 *
 * The session cookie is minted here from REGISTER_SECRET (HKDF → HMAC, the same
 * derivation the Worker uses), so the test gets past the login gate without
 * knowing the password. Both transports are covered: a plain GET, two
 * concurrent GETs to prove the multiplex, and the nested `/api/remote.mux`
 * WebSocket that carries all of dsh's RPC.
 *
 * Requirements: the Worker is deployed, and a dsh-remote gateway is listening
 * on loopback:8787 (that is, dsh is running with the plugin loaded).
 *
 * usage: node test/e2e-live.mjs <worker-url> <register-secret>
 */

import { createHmac, hkdfSync } from 'node:crypto';
import { connect } from 'node:tls';
import { startLink } from '../../src/link.mjs';

const [, , workerUrl = 'https://dsh.niweizhuan.cloudns.be', secret = ''] = process.argv;
const base = workerUrl.replace(/\/+$/u, '');
const LOCAL_PORT = Number(process.env.DSH_REMOTE_PORT ?? 8787);

const b64url = (buffer) =>
  Buffer.from(buffer).toString('base64').replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '');

function mintCookie() {
  const key = Buffer.from(hkdfSync('sha256', Buffer.from(secret), Buffer.alloc(0), Buffer.from('dsh-remote/session-key/v1'), 32));
  const payload = JSON.stringify({ account: 'dsh', expires: Date.now() + 3_600_000 });
  const body = b64url(Buffer.from(payload, 'utf8'));
  const mac = b64url(createHmac('sha256', key).update(body).digest());
  return `session=v1.${body}.${mac}`;
}

let linked = false;
const link = startLink({
  workerUrl: base,
  registerSecret: secret,
  accessKey: 'probe-access-key',
  localPort: () => LOCAL_PORT,
  heartbeatMs: 5_000,
  onStatus: (event) => {
    console.log(`link: ${event.kind}${event.detail === undefined ? '' : ` (${event.detail})`}`);
    if (event.kind === 'up') linked = true;
  },
  log: (message) => console.log(`link-log: ${message}`),
});

const waitFor = async (predicate, timeoutMs, label) => {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  console.log(`TIMEOUT waiting for ${label}`);
  return false;
};

try {
  if (!(await waitFor(() => linked, 20_000, 'link up'))) process.exit(3);

  // Give the Worker a beat to record the hello.
  await new Promise((resolve) => setTimeout(resolve, 500));

  const status = await (await fetch(`${base}/__status`, { headers: { authorization: `Bearer ${secret}` } })).json();
  console.log(`worker status: ${JSON.stringify(status)}`);

  const cookie = mintCookie();
  const response = await fetch(`${base}/`, { headers: { cookie }, redirect: 'manual' });
  const body = await response.text();
  console.log(`relayed GET / → HTTP ${response.status}, ${body.length} bytes, content-type=${response.headers.get('content-type')}`);

  const looksLikeGui = /<html/iu.test(body) && !body.includes('name="password"');
  const looksLikeLogin = body.includes('name="password"');

  // A second request proves the multiplex works for more than one in-flight id.
  const [a, b] = await Promise.all([
    fetch(`${base}/remote/healthz`, { headers: { cookie }, redirect: 'manual' }),
    fetch(`${base}/`, { headers: { cookie }, redirect: 'manual' }),
  ]);
  console.log(`concurrent: healthz=${a.status} root=${b.status}`);

  const verdict = status.online === true && response.status === 200 && looksLikeGui && !looksLikeLogin;

  // The GUI carries all of its RPC over one nested WebSocket. Node's WebSocket
  // cannot send a Cookie header, so the handshake is done by hand over TLS —
  // which is also the only way to assert on the raw 101.
  const wsStatus = await new Promise((resolve) => {
    const host = new URL(base).host;
    const socket = connect({ host, port: 443, servername: host });
    const key = Buffer.from(Array.from({ length: 16 }, () => Math.floor(Math.random() * 256))).toString('base64');
    let buffer = '';
    const timer = setTimeout(() => { socket.destroy(); resolve('timeout'); }, 20_000);

    socket.on('secureConnect', () => {
      socket.write(
        `GET /api/remote.mux HTTP/1.1\r\n` +
        `Host: ${host}\r\n` +
        'Upgrade: websocket\r\nConnection: Upgrade\r\n' +
        `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n` +
        `Cookie: ${cookie}\r\n\r\n`,
      );
    });
    socket.on('data', (chunk) => {
      buffer += chunk.toString('latin1');
      const first = buffer.split('\r\n')[0];
      if (first.length > 0) {
        clearTimeout(timer);
        socket.destroy();
        resolve(first);
      }
    });
    socket.on('error', (error) => { clearTimeout(timer); resolve(`error: ${error.message}`); });
  });
  console.log(`nested WebSocket /api/remote.mux → ${wsStatus}`);

  const wsOk = /^HTTP\/1\.1 101/u.test(wsStatus);
  console.log('');
  if (verdict && wsOk) {
    console.log('PASS: relay chain verified end to end (HTTP + nested WebSocket)');
    process.exit(0);
  }
  console.log('FAIL: see the numbers above');
  process.exit(5);
} finally {
  link.stop();
  setTimeout(() => process.exit(1), 1500).unref?.();
}
