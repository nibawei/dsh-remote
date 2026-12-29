/**
 * Regression suite for dsh-remote.
 *
 * Every case drives the plugin's real code — the route handlers it registers,
 * the component it mounts, the script it injects — with mock service objects
 * that carry this machine's real shapes. Nothing here asserts on a string in a
 * file; a case fails if the behaviour changes, which is the point.
 *
 * Run: node test/run.mjs
 */

import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { check, section, report, reactStub, walk, textOf, classOf, expand } from './harness.mjs';
import { eventually, startFakeEdge } from './fake-edge.mjs';

const ROOT = new URL('..', import.meta.url);
const read = (p) => readFileSync(new URL(p, ROOT), 'utf8');

/** Build a context that records the routes and taps a real apply() installs. */
function mountPlugin({ sessions = [], workspaces = [], created = [], disposers } = {}) {
  const routes = new Map();
  let taps = 0;
  const ctx = {
    logger: { info: () => {} },
    on: () => {},
    // Keep the real disposers when the caller wants to tear the plugin down
    // again: a second instance in one test process would otherwise leave a
    // listener and a link running.
    effect: (fn) => {
      const dispose = fn();
      if (Array.isArray(disposers) && typeof dispose === 'function') disposers.push(dispose);
      return () => {};
    },
    webServer: {
      port: 19387,
      register: (route) => { routes.set(route.path, route.handler); return () => {}; },
      tapIndex: () => { taps += 1; return () => {}; },
    },
    sessionQuery: { listSessions: async () => sessions },
    workspaceRegistry: {
      list: () => workspaces,
      create: async (path, title) => { created.push({ path, title }); return { path, title }; },
    },
  };
  const mod = createRequire(import.meta.url)('node:module');
  return import(new URL('index.js', ROOT).href).then((plugin) => {
    plugin.apply(ctx);
    return { routes, taps: () => taps, created, plugin };
  });
}

/** Call a registered route the way the HTTP server would. */
function call(routes, path, { method = 'GET', body, query = '', headers = {}, socket = {} } = {}) {
  return new Promise((resolve) => {
    const chunks = [];
    if (body !== undefined) chunks.push(Buffer.from(body));
    let status = 0;
    let outHeaders = {};
    let out = '';
    const req = {
      method,
      headers,
      url: path + query,
      socket,
      on(event, handler) {
        if (event === 'data') for (const c of chunks) handler(c);
        if (event === 'end') handler();
        return this;
      },
      destroy() {},
    };
    const res = {
      writeHead(s, h) { status = s; outHeaders = h ?? {}; },
      end(b) { out = b === undefined ? '' : String(b); resolve({ status, headers: outHeaders, body: out }); },
      destroy() { resolve({ status, headers: outHeaders, body: out }); },
    };
    routes.get(path)(req, res);
  });
}

// Discovery stats the filesystem now, so a "missing project" has to be a real
// directory and a "vanished" one a path that does not exist.
//
// `fileURLToPath`, not `.pathname`: on Windows the latter answers
// `/D:/…/test`, which is not a path any filesystem call accepts — every
// directory then looked vanished and the discovery cases failed for a reason
// that had nothing to do with discovery.
const REAL_DIR = fileURLToPath(new URL('.', import.meta.url)).replace(/[\\/]$/u, '');
const GONE_DIR = '/nonexistent/definitely-not-here';
const SESSIONS = [
  { header: { cwd: REAL_DIR } }, { header: { cwd: REAL_DIR } },
  { header: { cwd: GONE_DIR } }, { header: { cwd: GONE_DIR } },
  { header: { cwd: GONE_DIR } }, { header: { cwd: GONE_DIR } },
  { header: { cwd: '/w/known' } },
  { header: {} },                                  // no cwd must be skipped
];
const WORKSPACES = [
  { path: '/w/app', title: 'app', sessionIds: ['a', 'b'], status: async () => 'ok' },
  { path: '/w/known', title: 'known', sessionIds: ['c'], status: async () => 'ok' },
  { path: '/w/gone', title: 'gone', sessionIds: [], status: async () => 'missing-dir' },
];

// ── injection ───────────────────────────────────────────────────────────────
section('inject.mjs');
{
  const { injectMobileShell } = await import(new URL('src/inject.mjs', ROOT).href);
  const once = injectMobileShell('<!doctype html><html><head><title>t</title></head><body>x</body></html>');
  for (const needle of [
    'rel="manifest"',
    'apple-touch-icon',
    'apple-mobile-web-app-capable',
    'black-translucent',
    'viewport-fit=cover',
    'data-dsh-remote="mobile"',
  ]) check(`injects ${needle}`, once.includes(needle));
  check('idempotent', injectMobileShell(once) === once);
  check('keeps the original document', once.includes('<title>t</title>') && once.includes('>x<'));

  // dsh ships its own manifest link, and the first one in a document wins.
  const withHarness = '<html><head><link rel="manifest" href="./manifest.webmanifest"><meta name="theme-color" content="#111"><title>t</title></head><body>x</body></html>';
  const swapped = injectMobileShell(withHarness);
  check('replaces the harness manifest instead of adding a second',
    (swapped.match(/rel="manifest"/g) ?? []).length === 1, `${(swapped.match(/rel="manifest"/g) ?? []).length} links`);
  check('the surviving manifest is this plugin\'s',
    swapped.includes('href="/remote.webmanifest"') && !swapped.includes('./manifest.webmanifest'));
  check('replaces the harness theme-color too',
    (swapped.match(/name="theme-color"/g) ?? []).length === 1,
    `${(swapped.match(/name="theme-color"/g) ?? []).length} meta tags`);
}

// ── the ball's touch-action, resolved the way the browser resolves it ────────
// The status ball is a `button[aria-label]` too, and a generic rail rule with
// exactly that selector once overrode `.dshrb-ball { touch-action: none }` with
// `manipulation` — 0,1,1 beats 0,1,0. A finger drag then became a page pan, the
// browser sent `pointercancel` after the first `pointermove`, and the ball could
// not be moved by touch while a mouse still dragged it. This check reads the
// shipped stylesheet and runs the same cascade for the ball's element, so the
// rule that caused it cannot come back unnoticed.
section('the ball is draggable by touch');
{
  // Comments are stripped first: they name `touch-action` while explaining it,
  // and an unstripped comment would be read as a selector.
  const sheet = read('public/remote-mobile.css').replace(/\/\*[\s\S]*?\*\//g, '');
  /** The element the drag code mounts. */
  const BALL = { tag: 'button', id: 'dshr-ball', classes: ['dshrb-ball'], attrs: ['aria-label'] };

  /** Split a compound selector into its simple parts, or throw on anything else. */
  function parts(selector) {
    const tokens = selector.trim().match(/(?:[.#][A-Za-z0-9_-]+|\[[^\]]+\]|[A-Za-z][A-Za-z0-9-]*|::?[A-Za-z-]+(?:\([^()]*\))?)/g) ?? [];
    if (tokens.join('') !== selector.trim()) throw new Error(`selector not understood: ${selector}`);
    return tokens;
  }

  /** [ids, classes/attributes/pseudo-classes, elements] — enough for these sheets. */
  function weigh(selector) {
    let a = 0;
    let b = 0;
    let c = 0;
    for (const token of parts(selector)) {
      if (token.startsWith('#')) a += 1;
      else if (token.startsWith('.')) b += 1;
      else if (token.startsWith('[')) b += 1;
      else if (token.startsWith(':not(')) {
        const inner = token.slice(5, -1);
        const most = Math.max(...inner.split(',').map((each) => weigh(each)));
        a += Math.floor(most / 10_000);
        b += Math.floor((most % 10_000) / 100);
        c += most % 100;
      } else if (token.startsWith(':')) b += 1;
      else c += 1;
    }
    return a * 10_000 + b * 100 + c;
  }

  /** Whether this compound selector can match the mounted ball. */
  function hits(selector) {
    for (const token of parts(selector)) {
      if (token.startsWith('#')) {
        if (token.slice(1) !== BALL.id) return false;
      } else if (token.startsWith('.')) {
        if (!BALL.classes.includes(token.slice(1))) return false;
      } else if (token.startsWith('[')) {
        const name = token.slice(1, -1);
        if (name.includes('=')) throw new Error(`attribute values are not checked here: ${token}`);
        if (!BALL.attrs.includes(name)) return false;
      } else if (token.startsWith(':not(')) {
        if (hits(token.slice(5, -1))) return false;
      } else if (token.startsWith(':')) {
        // A transient state (`:active`, `:hover`): it does match sometimes, and
        // "while pressed" is exactly when touch-action decides the gesture.
      } else if (token.toLowerCase() !== BALL.tag) return false;
    }
    return true;
  }

  /** Every `touch-action` declaration, with the selectors that carry it. */
  const declarations = [];
  for (const rule of sheet.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const prelude = rule[1].trim();
    if (prelude.startsWith('@')) continue;
    const found = /touch-action\s*:\s*([^;}]+)/i.exec(rule[2]);
    if (found === null) continue;
    for (const selector of prelude.split(',')) {
      declarations.push({ selector: selector.trim(), value: found[1].trim().toLowerCase() });
    }
  }

  const reaching = declarations.filter((entry) => hits(entry.selector));
  check('the stylesheet declares the ball\'s touch-action', reaching.length > 0,
    JSON.stringify(declarations));
  check('every rule that can match the ball allows no gesture but ours',
    reaching.every((entry) => entry.value === 'none'),
    JSON.stringify(reaching));
  const winner = reaching.reduce((best, entry) => (best === undefined || weigh(entry.selector) >= weigh(best.selector)) ? entry : best, undefined);
  check('and that is the one the cascade picks',
    winner !== undefined && winner.value === 'none',
    `winner: ${winner === undefined ? 'none' : `${winner.selector} → ${winner.value}`}`);
  check('the icon-rail rule keeps its gesture behaviour for real rail buttons',
    declarations.some((entry) => entry.value === 'manipulation') &&
      declarations.filter((entry) => entry.value === 'manipulation').every((entry) => !hits(entry.selector)),
    JSON.stringify(declarations));
}

// ── routes ──────────────────────────────────────────────────────────────────
const created = [];
const { routes } = await mountPlugin({ sessions: SESSIONS, workspaces: WORKSPACES, created });

section('asset routes');
for (const [path, type] of [
  ['/remote.webmanifest', 'application/manifest+json'],
  ['/remote-icon-180.png', 'image/png'],
  ['/remote-icon-192.png', 'image/png'],
  ['/remote-icon-512.png', 'image/png'],
  ['/remote.svg', 'image/svg+xml'],
]) {
  const r = await call(routes, path);
  check(`${path} → 200 ${type}`, r.status === 200 && (r.headers['content-type'] ?? '').includes(type),
    `status=${r.status} type=${r.headers['content-type']}`);
}

section('QR endpoint');
{
  const longKey = 'K'.repeat(43);
  const url = `http://192.168.1.5:8787/?k=${longKey}`;
  const ok = await call(routes, '/remote/api/qr', { query: '?text=' + encodeURIComponent(url) });
  check('200 with SVG', ok.status === 200 && ok.headers['content-type'].includes('image/svg+xml'));
  check('emits an svg element', ok.body.startsWith('<svg'));
  const empty = await call(routes, '/remote/api/qr');
  check('400 without text', empty.status === 400);
  const long = await call(routes, '/remote/api/qr', { query: '?text=' + 'x'.repeat(3000) });
  check('400 for over-long text', long.status === 400);
  const wrong = await call(routes, '/remote/api/qr', { method: 'POST', query: '?text=abc' });
  check('405 for POST', wrong.status === 405);
}

section('pairing prompt script');
{
  // The document and the client bundle both load this one URL. It has to be a
  // real route, not an inline blob, or a window whose document was fetched
  // before the plugin's tap registered would never get a prompt.
  const file = await call(routes, '/remote/pair-prompt.js');
  check('served as JavaScript', file.status === 200
    && String(file.headers['content-type']).includes('text/javascript'), file.headers['content-type']);
  check('never cached', String(file.headers['cache-control']).includes('no-store'), file.headers['cache-control']);
  check('it is the prompt', file.body.includes('__dshrPairPrompt') && file.body.includes('/remote/api/pair-state'));
  check('it carries its own stylesheet', file.body.includes('.dshr-modal-card'));

  const injected = (await import(new URL('src/inject.mjs', ROOT).href))
    .injectMobileShell('<!doctype html><html><head></head><body>x</body></html>');
  check('the document asks for it', injected.includes('/remote/pair-prompt.js'));
  check('the tag is identifiable', injected.includes('id="dshr-pair-prompt"'));
}

section('pairing endpoints');
{
  const route = routes.get('/remote/api/pair-state');
  check('the pairing watcher has an endpoint', typeof route === 'function');
  const answer = await call(routes, '/remote/api/pair-state');
  const body = JSON.parse(answer.body);
  check('nothing is needed before the edge says so',
    body.needed === false && body.paired === false && body.since === 0, answer.body);
  // The six digits are displayed on the phone, so a request that is not from
  // this machine must never make a dialog appear.
  check('a call from elsewhere is not offered the prompt', body.local === false, answer.body);
  check('the answer carries the budget fields', typeof body.retryAt === 'number', answer.body);
  // Nothing may prompt a caller that is not on this machine, and a stray query
  // string must not change the answer.
  const stray = await call(routes, '/remote/api/pair-state', { query: '?since=1&x=2' });
  check('a stray query is ignored', stray.status === 200 && JSON.parse(stray.body).needed === false);

  const pair = await call(routes, '/remote/api/pair', { method: 'POST', body: JSON.stringify({ code: '12345' }) });
  check('a five-digit code is refused', pair.status === 400 && JSON.parse(pair.body).ok === false, pair.body);
  const get = await call(routes, '/remote/api/pair');
  check('405 for GET on pair', get.status === 405);
}

// ── the status ball ─────────────────────────────────────────────────────────
// The pure half first: which gate a page came through decides what the panel
// may claim, and that answer is only available on the server.
section('status module');
{
  const { remoteStatus, classifyEntry } = await import(new URL('src/status.mjs', ROOT).href);
  const NOW = 1_700_000_000_000;

  const relayed = remoteStatus({
    request: {
      socket: { remoteAddress: '127.0.0.1' },
      headers: { host: '127.0.0.1:8787', 'x-dsh-remote-via': 'edge' },
    },
    store: { worker: { url: 'https://dsh.example.com' }, cookieDays: 30 },
    runtime: { link: '已连接', paired: true, daysLeft: 179 },
    online: true,
    gui: '127.0.0.1:19387',
    now: NOW,
  });
  check('a relayed request is recognised as the edge', relayed.mode === 'edge', relayed.mode);
  // The link hop strips the public Host, so the Worker's configured address is
  // the only truthful name for the page the phone is on.
  check('the entry is the Worker address', relayed.entry === 'dsh.example.com', relayed.entry);
  check('the relay reports its own link state', relayed.online === true && relayed.link === '已连接', JSON.stringify(relayed));
  check('the key state rides along', relayed.paired === true && relayed.daysLeft === 179, JSON.stringify(relayed));
  check('the edge route has no cookie to describe', relayed.auth === undefined, JSON.stringify(relayed.auth));

  const linkDown = remoteStatus({
    request: {
      socket: { remoteAddress: '127.0.0.1' },
      headers: { host: '127.0.0.1:8787', 'x-dsh-remote-via': 'edge' },
    },
    store: { worker: { url: 'https://dsh.example.com' } },
    runtime: { link: '断开，重试中', linkDetail: 'link closed', paired: true, daysLeft: 40 },
    online: false,
    now: NOW,
  });
  check('a dropped relay is reported as offline', linkDown.online === false, String(linkDown.online));
  check('and it keeps the reason', linkDown.detail === 'link closed', String(linkDown.detail));

  const lan = remoteStatus({
    request: { socket: { remoteAddress: '192.168.1.7' }, headers: { host: '192.168.1.7:8787' } },
    store: { cookieDays: 30 },
    runtime: {},
    via: 'cookie',
    expiresAt: NOW + 10 * 86_400_000,
    online: false,
    now: NOW,
  });
  check('a LAN browser is recognised', lan.mode === 'lan', lan.mode);
  check('a LAN request needs no link to be online', lan.online === true, String(lan.online));
  // The signed cookie already carries its own expiry; nothing else has to know.
  check('the session life comes from the cookie', lan.auth.via === 'cookie' && lan.auth.days === 10,
    JSON.stringify(lan.auth));
  check('there is no edge key to report off the relay', lan.paired === undefined, JSON.stringify(lan));

  const tunnel = remoteStatus({
    request: { socket: { remoteAddress: '127.0.0.1' }, headers: { host: 'xxx.trycloudflare.com' } },
    store: {},
    runtime: {},
    via: 'cookie',
    now: NOW,
  });
  check('a tunnelled page is a tunnel, not the relay', tunnel.mode === 'tunnel', tunnel.mode);
  check('an expired cookie reports zero days, never negative', tunnel.auth.days === 0, String(tunnel.auth.days));

  const local = classifyEntry({ socket: { remoteAddress: '::1' }, headers: { host: '127.0.0.1:19387' } });
  check('loopback with a loopback Host is this machine', local.mode === 'local', local.mode);
}

section('status ball endpoints');
{
  const relayHeaders = { host: '127.0.0.1:8787', 'x-dsh-remote-via': 'edge' };
  const relaySocket = { remoteAddress: '127.0.0.1' };

  const relayed = await call(routes, '/remote/api/status', { headers: relayHeaders, socket: relaySocket });
  check('the ball has an endpoint', relayed.status === 200 && String(relayed.headers['content-type']).includes('application/json'),
    `status=${relayed.status} type=${relayed.headers['content-type']}`);
  // The edge caches a 200 for a year unless the gateway says otherwise, and a
  // frozen "is the link up" is worse than no answer at all.
  check('the answer is never cacheable', String(relayed.headers['cache-control']).includes('no-store'),
    relayed.headers['cache-control']);
  check('it reports the relay mode', JSON.parse(relayed.body).mode === 'edge', relayed.body);

  const lan = await call(routes, '/remote/api/status', {
    headers: { host: '192.168.1.7:8787' },
    socket: { remoteAddress: '192.168.1.7' },
  });
  const lanBody = JSON.parse(lan.body);
  check('a LAN reader is told it is on the LAN', lanBody.mode === 'lan', lan.body);
  check('and how long this device stays signed in', lanBody.online === true && lanBody.auth.via === 'cookie' && lanBody.auth.days > 0, lan.body);

  const wrong = await call(routes, '/remote/api/status', { method: 'POST' });
  check('it is read-only', wrong.status === 405, `HTTP ${wrong.status}`);

  // One URL, both gates: the Worker handles `/__logout` itself, and the
  // gateway answers the same path for LAN and tunnel entries.
  for (const path of ['/remote/logout', '/__logout']) {
    const page = await call(routes, path);
    check(`${path} offers a POST, not a mutating GET`,
      page.status === 200 && page.body.includes('method="post"') && page.body.includes(`action="${path}"`),
      `status=${page.status}`);
    const done = await call(routes, path, { method: 'POST' });
    check(`${path} POST redirects away from the session`,
      done.status === 303 && done.headers.location === '/', `status=${done.status} location=${done.headers.location}`);
    check(`${path} POST expires the cookie`,
      String(done.headers['set-cookie']).includes('Max-Age=0'), done.headers['set-cookie']);
  }
}


// ── the shell version the edge caches the document under ────────────────────
section('shell version');
{
  const { createServer } = await import('node:http');
  const { computeShellVersion } = await import(new URL('src/link.mjs', ROOT).href);

  const server = createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end('<html><head><link rel="stylesheet" href="/app-def456.css"></head>' +
      '<body><script type="module" src="/index-abc123.js"></script></body></html>');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  try {
    const port = server.address().port;
    const first = await computeShellVersion(port, 'stamp-a');
    const again = await computeShellVersion(port, 'stamp-a');
    const other = await computeShellVersion(port, 'stamp-b');
    check('a version is short and stable', first.length === 16 && first === again, first);
    // The stamp is what lets a plugin update reach a phone: without it the edge
    // keeps serving the shell it cached the first time, because a plugin half
    // adds no dsh asset name for the version to notice.
    check('a changed stamp rotates the version', first !== other, `${first} / ${other}`);
    check('this plugin stamps its own client half', read('index.js').includes('ownClientStamp()'));
  } finally {
    server.close();
  }
}

// ── project discovery ───────────────────────────────────────────────────────
section('project discovery');
{
  const cfg = await call(routes, '/remote/api/config');
  const body = JSON.parse(cfg.body);
  const p = body.projects;
  check('counts distinct cwds, skipping the empty one', p.total === 3, `total=${p.total}`);
  check('reports registered workspaces', p.registered.length === 3, `n=${p.registered.length}`);
  check('names the missing project', p.missing.length === 1 && p.missing[0].path === REAL_DIR,
    JSON.stringify(p.missing.map((m) => m.path)));
  check('a project whose directory is gone is reported separately',
    p.vanished.length === 1 && p.vanished[0].path === GONE_DIR,
    JSON.stringify(p.vanished.map((m) => m.path)));
  check('and it is not offered as registerable',
    !p.missing.some((m) => m.path === GONE_DIR));
  check('counts sessions for the vanished project',
    p.vanished.every((m) => m.sessions === 4), JSON.stringify(p.vanished));
  check('flags a workspace whose directory is gone', p.orphaned === 1, `orphaned=${p.orphaned}`);
  check('registered entries carry the session count from the registry',
    p.registered.find((r) => r.title === 'app')?.sessions === 2,
    JSON.stringify(p.registered.map((r) => `${r.title}:${r.sessions}`)));
  check('an already-owned directory is not reported as missing',
    !p.missing.some((m) => m.path === '/w/app') && !p.missing.some((m) => m.path === '/w/known'),
    JSON.stringify(p.missing.map((m) => m.path)));

  section('project sync');
  const sync = await call(routes, '/remote/api/sync', { method: 'POST' });
  const synced = JSON.parse(sync.body);
  check('registers only the real directory', created.length === 1 && created[0].path === REAL_DIR,
    JSON.stringify(created));
  check('never tries to register a directory that is gone',
    !created.some((c) => c.path === GONE_DIR), JSON.stringify(created));
  check('reports no failures', synced.synced.failed.length === 0);
  const get = await call(routes, '/remote/api/sync');
  check('405 for GET on sync', get.status === 405);
}

// ── the standalone page ─────────────────────────────────────────────────────
section('config page');
{
  const { renderConfigPage } = await import(new URL('src/config-page.mjs', ROOT).href);
  const html = renderConfigPage({
    store: { port: 8787, accessKey: 'K'.repeat(43), relay: { mode: 'cloudflare', host: '', user: '', sshPort: 22, remotePort: 8787, password: '' } },
    status: { gateway: 'listening', tunnel: 'up', publicUrl: 'https://x.trycloudflare.com', lanUrls: ['http://192.168.1.5:8787'] },
    projects: { total: 3, registered: [], missing: [{ title: 'lost', sessions: 4 }] },
  });
  const order = ['扫码打开', '当前状态', '项目', '中继服务器', '怎么用'].map((h) => html.indexOf(`<h2>${h}`));
  check('sections appear in order', order.every((v, i) => v > 0 && (i === 0 || v > order[i - 1])), JSON.stringify(order));
  check('the QR codes come before the status block',
    html.indexOf('<img class="qr"') < html.indexOf('<h2>当前状态'));
  check('names the missing project with its session count', html.includes('lost — 4 个会话'));
  check('collapses the relay form', html.includes('<details') && html.includes('<summary>'));
  check('points at the settings section', html.includes('设置 → 远程访问'));
}

section('gateway authorize');
{
  const { authorize, mintRemoteCookie } = await import(new URL('src/config.mjs', ROOT).href);
  const KEY = 'K'.repeat(43);
  const req = (over = {}) => ({ headers: {}, socket: { remoteAddress: '203.0.113.9' }, url: '/', ...over });

  check('loopback on a local authority is trusted',
    authorize(req({ socket: { remoteAddress: '127.0.0.1' }, headers: { host: '192.168.1.5:8787' } }), KEY).via === 'loopback');

  // Every tunnel also connects from 127.0.0.1. Without the Host check the
  // public URL would silently inherit the loopback exemption.
  check('loopback through a public host is not trusted',
    authorize(req({ socket: { remoteAddress: '127.0.0.1' }, headers: { host: 'x.trycloudflare.com' } }), KEY).ok === false);

  // The Worker cannot use ?k=: the gateway answers a query key with a 303, and
  // a 303 rewrites a POST into a GET.
  check('the Worker header authenticates', authorize(req({ headers: { 'x-dsh-remote-key': KEY } }), KEY).via === 'header');
  check('a wrong header is refused', authorize(req({ headers: { 'x-dsh-remote-key': 'nope' } }), KEY).ok === false);
  check('a wrong-length header is refused without throwing',
    authorize(req({ headers: { 'x-dsh-remote-key': KEY + 'x' } }), KEY).ok === false);
  check('?k= still authenticates', authorize(req({ url: `/x?k=${KEY}` }), KEY).via === 'key');
  check('the exchanged cookie authenticates',
    authorize(req({ headers: { cookie: mintRemoteCookie(KEY, 30) } }), KEY).via === 'cookie');
  check('no credential at all is refused', authorize(req(), KEY).ok === false);
}

section('config page · worker');
{
  const { renderConfigPage } = await import(new URL('src/config-page.mjs', ROOT).href);
  const store = {
    port: 8787,
    accessKey: 'K'.repeat(43),
    relay: { mode: 'cloudflare', host: '', user: '', sshPort: 22, remotePort: 8787, password: '' },
    worker: { url: 'https://dsh-remote.sub.workers.dev', registerSecret: '***' },
  };
  const status = {
    gateway: 'listening', tunnel: 'up', publicUrl: 'https://x.trycloudflare.com',
    lanUrls: ['http://192.168.1.5:8787'], worker: 'https://dsh-remote.sub.workers.dev',
    workerUrl: 'https://dsh-remote.sub.workers.dev', link: '已连接',
  };
  const projects = { total: 0, registered: [], missing: [] };
  const html = renderConfigPage({ store, status, projects });

  check('offers the Worker login entry', html.includes('公网登录入口') && html.includes('https://dsh-remote.sub.workers.dev'));
  check('offers both Worker fields', html.includes('name="workerUrl"') && html.includes('name="workerRegisterSecret"'));
  check('reports the link as connected', html.includes('已连接'));

  // The standalone page cannot pair — the digits are shown on the phone and
  // typed into the GUI — but it must not claim the edge is happy when it is not.
  const expired = renderConfigPage({
    store,
    status: { ...status, paired: false, pair: { reason: 'expired', at: 1 } },
    projects,
  });
  check('reports an expired pairing instead of staying silent',
    expired.includes('远端配对') && expired.includes('密钥已过期'));
  check('points at where the code is typed', expired.includes('设置 → 远程访问'));
  const healthy = renderConfigPage({ store, status: { ...status, paired: true, daysLeft: 42, pair: null }, projects });
  check('reports a live key with its remaining life',
    healthy.includes('已配对') && healthy.includes('剩 42 天'));
  check('says nothing about pairing without a Worker',
    !renderConfigPage({
      store: { ...store, worker: { url: '', registerSecret: '' } },
      status: { ...status, workerUrl: undefined, link: '关闭' },
      projects,
    }).includes('远端配对'));
  check('never echoes the register secret', !html.includes('***'), 'secret leaked into the page');
  check('keeps the tunnel address as the direct route', html.includes('x.trycloudflare.com/?k='));

  const bare = renderConfigPage({
    store: { ...store, worker: { url: '', registerSecret: '' } },
    status: { ...status, worker: '未配置', workerUrl: undefined, link: '关闭' },
    projects,
  });
  check('omits the login entry when no Worker is configured', !bare.includes('公网登录入口'));
}

section('worker url');
{
  const { normalizeWorkerUrl } = await import(new URL('src/link.mjs', ROOT).href);
  check('strips one trailing slash', normalizeWorkerUrl('https://a.workers.dev/') === 'https://a.workers.dev');
  check('strips several', normalizeWorkerUrl('https://a.workers.dev///') === 'https://a.workers.dev');
  check('trims surrounding space', normalizeWorkerUrl('  https://a.workers.dev  ') === 'https://a.workers.dev');
  check('an unset address stays empty', normalizeWorkerUrl('') === '' && normalizeWorkerUrl(undefined) === '');
}

section('unlock page');
{
  const { renderUnlock } = await import(new URL('src/ui.mjs', ROOT).href);
  const html = renderUnlock({ days: 30, configPath: '/Users/someone/.dsh-remote/config.json' });
  check('never prints a filesystem path', !html.includes('/Users/'), 'path leaked');
  check('names the next action', html.includes('设置 → 远程访问'));
  check('keeps the ?k= fallback', html.includes('?k='));
}

// ── the client component ────────────────────────────────────────────────────
section('settings section component');
{
  const React = reactStub();
  const store = { def: undefined };
  const previousWindow = globalThis.window;
  globalThis.window = { __ModuleLoader__: { load: (def) => { store.def = def; } } };
  await import(new URL('client.js', ROOT).href + '?t=' + Date.now());
  globalThis.window = previousWindow;

  check('registers under its package id', store.def.id === 'dsh-remote', store.def.id);
  const mod = store.def.factory((name) => {
    if (name === 'react') return React.api;
    throw new Error('unexpected require: ' + name);
  });
  // One registration, and it is the settings page: the prompt belongs to the
  // injected script, because a slot can silently fail to mount.
  const registered = {};
  mod.apply({ slots: { inject: (key, cb) => cb(), register: (opts, c) => { registered[opts.name] = c; return () => {}; } } });
  const Component = registered['settings.section'];
  check('registers one settings section', typeof Component === 'function');
  check('registers nothing frame-wide', registered['shell.overlay'] === undefined,
    Object.keys(registered).join(','));
  check('declares the slots service', JSON.stringify(mod.inject) === '["slots"]');

  // The prompt script must be requested from the bundle as well: a window whose
  // document carried no tag (fetched before the plugin's tap registered) still
  // gets the prompt this way. One request, and a second apply adds nothing.
  const appended = [];
  let mountedScript = null;
  globalThis.document = {
    getElementById: () => mountedScript,
    createElement: () => ({ id: "", src: "", defer: false }),
    head: { appendChild: (node) => { appended.push(node); mountedScript = node; } },
  };
  try {
    const inert = { slots: { inject: () => {}, register: () => () => {} } };
    mod.apply(inert);
    check('the bundle asks for the prompt script',
      appended.length === 1 && appended[0].src === '/remote/pair-prompt.js', JSON.stringify(appended));
    mod.apply(inert);
    check('and asks only once', appended.length === 1, String(appended.length));
  } finally {
    delete globalThis.document;
  }

  const state = {
    port: 8787, accessKey: 'K'.repeat(43),
    relay: { mode: 'cloudflare', host: '', user: '', sshPort: 22, remotePort: 8787, password: '' },
    status: { gateway: 'listening', tunnel: 'up', publicUrl: 'https://x.trycloudflare.com' },
    lanUrls: ['http://192.168.1.5:8787'],
    lanInterfaces: [{ name: 'en0', url: 'http://192.168.1.5:8787' }, { name: 'utun3', url: 'http://10.8.0.2:8787' }],
    autoSyncProjects: false,
    projects: {
      total: 3,
      registered: [
        { path: '/w/app', title: 'app', sessions: 2, present: true },
        { path: '/w/gone', title: 'gone', sessions: 0, present: false },
      ],
      missing: [{ path: '/w/lost', title: 'lost', sessions: 4 }],
      vanished: [{ path: '/w/gone-dir', title: 'gone-dir', sessions: 2 }],
    },
  };
  React.seed([
    state,
    { mode: 'cloudflare', host: '', user: '', sshPort: 22, remotePort: 8787, password: '' },
    false, '', '', '', { current: undefined }, { current: undefined },
  ]);
  const tree = walk(Component({}));
  const expanded = expand(tree, ['RemoteAccess']);
  const text = textOf(expanded);
  const classes = classOf(expanded);

  check('shows a per-project list', classes.includes('dshr-plist'));
  check('lists a healthy project with its count', /app/.test(text) && /2 个会话/.test(text));
  check('marks a missing project', /＋/.test(text) && /lost/.test(text) && /4 个会话/.test(text));
  check('marks an orphaned workspace', /✕/.test(text) && /gone/.test(text));
  check('marks a deleted directory differently', /—/.test(text) && /gone-dir/.test(text) && /目录已删除/.test(text));
  check('warns when something is wrong', classes.includes('dshr-warn-card'));
  check('offers the补齐 action', /补齐这 1 个项目（4 个会话）/.test(text), text.match(/补齐[^ ]*/)?.[0]);
  check('offers the auto-sync toggle',
    expanded.some((n) => n.type === 'input' && n.props.type === 'checkbox' && n.props.checked === false));
  // Two codes: the public entry, and the one LAN adapter a phone can reach.
  // A machine with a VPN lists three addresses and exactly one of them works,
  // so three codes would be three guesses.
  check('renders a code for the entry and for the reachable adapter',
    expanded.filter((n) => n.type === 'img' && n.props.className === 'dshr-qr').length === 2,
    String(expanded.filter((n) => n.type === 'img' && n.props.className === 'dshr-qr').length));
  check('still lists every adapter address', /10\.8\.0\.2/.test(text));
  check('labels the adapters', /网卡 en0/.test(text) && /网卡 utun3/.test(text));

  // With a Worker configured the login entry is what a phone is handed, and
  // the register secret — masked by the host — must not reach the browser.
  React.seed([
    {
      ...state,
      worker: { url: 'https://dsh-remote.sub.workers.dev', registerSecret: '***' },
      status: { ...state.status, worker: 'https://dsh-remote.sub.workers.dev', link: '已连接' },
    },
    {
      mode: 'cloudflare', host: '', user: '', sshPort: 22, remotePort: 8787, password: '',
      workerUrl: 'https://dsh-remote.sub.workers.dev', workerRegisterSecret: '',
    },
    false, '', '', '', { current: undefined }, { current: undefined },
  ]);
  const edged = expand(walk(Component({})), ['RemoteAccess']);
  const edgeText = textOf(edged);
  check('leads with the Worker entry',
    /手机入口/.test(edgeText) && /公网/.test(edgeText) && /dsh-remote\.sub\.workers\.dev/.test(edgeText));
  check('reports the link as connected', /已连接/.test(edgeText));
  check('keeps the tunnel address as the fallback', /x\.trycloudflare\.com/.test(edgeText));
  check('never shows the register secret', !edgeText.includes('***'));

  // all-clear state
  React.seed([
    { ...state, projects: { total: 2, registered: state.projects.registered.slice(0, 1), missing: [], vanished: [], orphaned: 0 } },
    { mode: 'off', host: '', user: '', sshPort: 22, remotePort: 8787, password: '' },
    false, '', '', '', { current: undefined }, { current: undefined },
  ]);
  const clean = { text: textOf(expand(walk(Component({})), ['RemoteAccess'])), classes: classOf(expand(walk(Component({})), ['RemoteAccess'])) };
  React.seed([
    { ...state, projects: { total: 2, registered: [state.projects.registered[0]], missing: [], vanished: [], orphaned: 0 } },
    { mode: 'off', host: '', user: '', sshPort: 22, remotePort: 8787, password: '' },
    false, '', '', '', { current: undefined }, { current: undefined },
  ]);
  const settled = expand(walk(Component({})), ['RemoteAccess']);
  check('all-clear uses the ok card', classOf(settled).includes('dshr-ok-card'));
  check('all-clear has no action button', !/补齐这/.test(textOf(settled)),
    textOf(settled).match(/补齐这[^ ]*/)?.[0]);
  check('all-clear still offers the toggle', /启动时自动补齐/.test(textOf(settled)));

  // The edge's instruction has to be visible on the page too: the dialog can
  // be dismissed, and a warning nobody can find again is the same as none.
  const pairSeed = [
    {
      ...state,
      worker: { url: 'https://dsh-remote.sub.workers.dev', registerSecret: '' },
      status: { ...state.status, link: '已连接', paired: false },
      pair: { reason: 'expired', at: 1_700_000_000_000 },
    },
    { mode: 'cloudflare', host: '', user: '', sshPort: 22, remotePort: 8787, password: '' },
    false, '', '', '', { current: undefined }, { current: undefined },
  ];
  React.seed(pairSeed);
  const expired = expand(walk(Component({})), ['RemoteAccess']);
  const expiredText = textOf(expired);
  check('marks an expired key on the page', /公网入口需要重新激活/.test(expiredText));
  check('offers the prompt again after a dismissal', /填配对码/.test(expiredText));
  check('states the pairing condition in the status rows', /密钥已过期，要重新配对/.test(expiredText));
  check('does not open the dialog unprompted',
    !classOf(expired).includes('dshr-scrim'));

  // The prompt the settings page can open by hand — same box the injected
  // script draws, and it must carry its own stylesheet because it can be the
  // only thing on screen.
  React.seed([
    { ...state, worker: { url: 'https://dsh-remote.sub.workers.dev', registerSecret: '' }, pair: { reason: 'expired', at: 7 } },
    { mode: 'cloudflare', host: '', user: '', sshPort: 22, remotePort: 8787, password: '' },
    false, '', '', '', { current: undefined }, { current: undefined },
    true, // manualPair
  ]);
  const manualTree = walk(Component({}));
  const dialogNode = manualTree.find((n) => typeof n === 'object' && n.type?.name === 'PairDialog');
  check('the settings page can open the prompt by hand', dialogNode !== undefined);
  // Call it as React would, with its own hooks at their defaults.
  React.seed([]);
  const prompt = walk(dialogNode.type(dialogNode.props));
  const sheets = prompt.filter((n) => n.type === 'style').map((n) => n.children.join(''));
  check('the prompt carries its own stylesheet', sheets.some((css) => css.includes('.dshr-dialog')),
    `${sheets.length} style element(s)`);
  check('the prompt asks for six numeric digits',
    prompt.some((n) => n.type === 'input' && n.props.inputMode === 'numeric' && n.props.maxLength === 6));
  check('the prompt names the expiry', /已过期/.test(textOf(prompt)));
}

// ── the pairing state machine ───────────────────────────────────────────────
section('pairing state machine');
{
  const { createPairState, PROMPT_LIMIT, PROMPT_WINDOW_MS } =
    await import(new URL('src/pair-state.mjs', ROOT).href + '?t=' + Date.now());
  const { PAIR_SIGNAL } = await import(new URL('src/link.mjs', ROOT).href);

  check('the prompt is rationed to two per ten minutes',
    PROMPT_LIMIT === 2 && PROMPT_WINDOW_MS === 600_000, `${PROMPT_LIMIT} / ${PROMPT_WINDOW_MS}`);

  let clock = 1_000;
  const state = createPairState(() => clock);

  check('starts with no instruction', state.value === null && state.clear() === false);
  check('records an expiry', state.note('expired') === true && state.value.reason === 'expired');
  check('stamps it with the clock', state.value.at === 1_000, String(state.value.at));
  // The heartbeat repeats the instruction every 30 s. A fresh stamp on each
  // repeat would make a dismissed dialog reappear forever.
  clock = 2_000;
  check('a repeat is not news', state.note('expired') === false && state.value.at === 1_000,
    String(state.value.at));
  check('a different reason is a new instruction',
    state.note('missing') === true && state.value.reason === 'missing' && state.value.at === 2_000);
  check('an unknown reason reads as "no key"',
    (() => { state.clear(); return state.note('something-else') === true && state.value.reason === 'missing'; })());
  clock = 3_000;
  check('force refreshes the same reason', state.note('missing', true) === true && state.value.at === 3_000);
  check('the value is a copy, not the state', (() => {
    const copy = state.value;
    copy.reason = 'expired';
    return state.value.reason === 'missing';
  })());
  check('clearing forgets it', state.clear() === true && state.value === null);

  // ── the rationing: at most two hand-outs per ten minutes ──
  //
  // The budget is spent when a prompt is *handed out*, not when the edge
  // repeats itself. An earlier revision spent it on every "yes" poll, and two
  // page loads could exhaust the quota before anything was on screen.
  // A diagnostic must be able to ask without taking the prompt: the live probe
  // uses this, and a probe that swallowed the hand-out would make the very thing
  // it was checking for disappear.
  const peeked = createPairState(() => clock);
  peeked.note('missing', true);
  check('a peek reports the prompt is due', peeked.answer({ local: true, peek: true }).needed === true);
  check('a peek does not take it', peeked.answer({ local: true, peek: true }).needed === true);
  check('and the real poll still gets it', peeked.answer({ local: true }).needed === true);
  check('which then closes it for good', peeked.answer({ local: true }).needed === false);

  const budget = createPairState(() => clock);
  clock = 100_000;
  budget.note('missing', true);
  const first = budget.answer({ local: true });
  check('a fresh instruction is handed out', first.needed === true);
  check('along with its stamp', first.since === 100_000, String(first.since));
  // Reloading the page must not summon the same dialog again: the host has
  // already marked this instruction shown.
  check('the same instruction is handed out once', budget.answer({ local: true }).needed === false);
  check('and polling never spends the budget again',
    budget.answer({ local: true }).needed === false && budget.answer({ local: true }).needed === false);

  // A reconnect against an edge with no key is a new instruction (`force`), so
  // the dialog comes up again — that is the "on first connect" case.
  clock = 150_000;
  budget.note('missing', true);
  check('a new connection may summon it again', budget.answer({ local: true }).needed === true);

  // The third inside one window is refused, and says when it could show.
  clock = 200_000;
  budget.note('missing', true);
  const refused = budget.answer({ local: true });
  check('a third hand-out inside the window is refused', refused.needed === false);
  check('and it names the moment a slot frees up',
    refused.retryAt === 100_000 + PROMPT_WINDOW_MS, String(refused.retryAt));
  // The instruction keeps standing rather than being lost: once the window has
  // slid, the poll that finds room shows it.
  clock = 100_000 + PROMPT_WINDOW_MS + 1;
  check('the deferred prompt is not lost', budget.answer({ local: true }).needed === true);
  check('and it is still only once', budget.answer({ local: true }).needed === false);

  // A remote caller never gets the prompt, and never spends the budget for the
  // machine that would.
  const remoteFirst = createPairState(() => clock);
  remoteFirst.note('expired', true);
  check('a remote caller is never offered the prompt',
    remoteFirst.answer({ local: false }).needed === false);
  check('a remote poll does not spend the budget',
    remoteFirst.answer({ local: true }).needed === true);

  // An accepted key ends the cycle; the next expiry starts with a full budget.
  const cycle = createPairState(() => clock);
  cycle.note('expired', true);
  check('the first cycle may show', cycle.answer({ local: true }).needed === true);
  cycle.note('expired', true);
  check('so may the second', cycle.answer({ local: true }).needed === true);
  cycle.clear();
  cycle.note('expired', true);
  check('a fresh cycle gets a fresh budget', cycle.answer({ local: true }).needed === true);

  check('the gateway and the edge agree on the signal name',
    PAIR_SIGNAL === 'pair-required' && read('worker/src/link.ts').includes('kind: "pair-required"'));
  // Both replies must carry it: a socket that has just come up must not wait a
  // full heartbeat interval to learn its key is dead.
  const worker = read('worker/src/link.ts');
  const carriers = worker.match(/signals: this\.interactionSignals\(\)/gu) ?? [];
  check('the greeting and the heartbeat both carry instructions', carriers.length === 2,
    String(carriers.length));
  check('an expired key is distinguished from a missing one',
    worker.includes('reason: this.accessKey === "" ? "missing" : "expired"'));
  // And the gateway asks immediately instead of waiting for the first interval.
  const gateway = read('src/link.mjs');
  check('the gateway beats as soon as the link opens',
    /addEventListener\("open",[\s\S]{0,700}beat\(\);/u.test(gateway));
}

// ── the injected mobile script ──────────────────────────────────────────────
section('mobile touch targets');
{
  const make = (geometry) => ({
    dataset: {}, style: {},
    getAttribute: () => 'x',
    getBoundingClientRect: () => ({ x: 0, width: 0, height: 0, ...geometry }),
  });
  const sidebarRow = make({ x: 8, width: 35, height: 28 });
  const railButton = make({ x: 10, width: 56, height: 28 });
  const already = make({ x: 200, width: 120, height: 44 });
  const previous = { document: globalThis.document, window: globalThis.window, setInterval: globalThis.setInterval };
  globalThis.document = { readyState: 'complete', querySelectorAll: () => [sidebarRow, railButton, already], addEventListener: () => {} };
  globalThis.window = { addEventListener: () => {} };
  globalThis.setInterval = () => 0;
  await import(new URL('public/remote-mobile.js', ROOT).href + '?t=' + Date.now());
  Object.assign(globalThis, previous);

  check('raises the height of a small target', railButton.style.minHeight === '44px', String(railButton.style.minHeight));
  check('never sets a width — it overflowed the 35px sidebar lane',
    sidebarRow.style.minWidth === undefined && railButton.style.minWidth === undefined,
    `sidebar=${sidebarRow.style.minWidth} rail=${railButton.style.minWidth}`);
  check('leaves a control that already measures up', already.style.minHeight === undefined && already.style.minHeight === undefined);
}

// ── the status ball, driven through a minimal DOM ───────────────────────────
// The panel is the only UI the plugin ships, and it only exists in a browser,
// so this drives the real script against a stub instead of asserting on strings.
section('status ball');
{
  /** Elements enough for the ball: attributes, listeners, children, a form. */
  function element(tag) {
    return {
      tagName: tag.toUpperCase(),
      children: [],
      style: {},
      dataset: {},
      attributes: {},
      listeners: {},
      className: '',
      id: '',
      textContent: '',
      offsetWidth: 46,
      appendChild(child) { this.children.push(child); return child; },
      setAttribute(name, value) { this.attributes[name] = String(value); },
      getAttribute(name) { return this.attributes[name] ?? null; },
      removeAttribute(name) { delete this.attributes[name]; },
      hasAttribute(name) { return this.attributes[name] !== undefined; },
      addEventListener(type, handler) { (this.listeners[type] ??= []).push(handler); },
      getBoundingClientRect() { return { left: 0, top: 0, right: 46, bottom: 46, width: 46, height: 46 }; },
      /** Reset by the script before a real submit; the stub records it instead. */
      submit() { this.submitted = true; },
    };
  }

  /** Depth-first search: ids are plain properties here, not attribute writes. */
  function find(root, predicate, out = []) {
    for (const child of root.children ?? []) {
      if (predicate(child)) out.push(child);
      find(child, predicate, out);
    }
    return out;
  }

  const fire = (node, type) => {
    for (const handler of node.listeners[type] ?? []) handler({ preventDefault() {}, type });
  };
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

  const previous = {
    document: globalThis.document, window: globalThis.window, location: globalThis.location,
    fetch: globalThis.fetch, setInterval: globalThis.setInterval,
  };
  const document = {
    readyState: 'complete',
    body: element('body'),
    createElement: element,
    getElementById: (id) => find(document.body, (node) => node.id === id)[0] ?? null,
    querySelectorAll: () => [],
    addEventListener: () => {},
  };
  globalThis.document = document;
  globalThis.window = { addEventListener: () => {}, innerWidth: 390, innerHeight: 844, localStorage: { getItem: () => null, setItem: () => {} } };
  globalThis.setInterval = () => 0;

  try {
    // ── on the relay ────────────────────────────────────────────────────────
    globalThis.location = { hostname: 'dsh.example.com', host: 'dsh.example.com' };
    const asked = [];
    globalThis.fetch = async (url) => {
      asked.push(String(url));
      return {
        ok: true,
        json: async () => ({
          ok: true, mode: 'edge', entry: 'dsh.example.com', online: true,
          link: '已连接', paired: true, daysLeft: 179, gui: '127.0.0.1:19387',
        }),
      };
    };
    await import(new URL('public/remote-mobile.js', ROOT).href + '?ball=' + Date.now());

    const ball = find(document.body, (node) => node.className === 'dshrb-ball')[0];
    check('mounts one floating ball away from loopback', ball !== undefined && find(document.body, (node) => node.className === 'dshrb-ball').length === 1);
    check('the ball can be told the state without opening it', ball.children.some((child) => child.className === 'dshrb-ball-dot'));

    const sheet = find(document.body, (node) => node.className === 'dshrb-sheet')[0];
    check('the sheet starts hidden', sheet.hasAttribute('hidden'));

    fire(ball, 'click');
    check('a tap opens it', !sheet.hasAttribute('hidden'));
    check('the panel has the three rows it needs', find(document.body, (node) => node.className === 'dshrb-v').length === 3);
    check('before the answer arrives it says it is checking',
      find(document.body, (node) => node.className === 'dshrb-v')[0].textContent === '检查中…');

    await tick();
    check('it asked the status endpoint', asked.length === 1 && asked[0].startsWith('/remote/api/status'), asked.join(','));
    // The edge may have cached an older deployment's answer for a year, so every
    // open is a fresh cache key.
    check('each reading is its own cache key', /[?&]t=\d+/u.test(asked[0] ?? ''), asked[0]);
    const values = find(document.body, (node) => node.className === 'dshrb-v');
    check('the link row carries the measured round trip', /^已连接 · \d+ ms$/u.test(values[0].textContent), values[0].textContent);
    check('the entry names the relay, not the stripped Host', values[1].textContent === '中继 · dsh.example.com', values[1].textContent);
    check('the key row reports the remaining life', values[2].textContent === '已配对 · 剩 179 天', values[2].textContent);
    check('a healthy answer lights the dot green', ball.dataset.state === 'ok', String(ball.dataset.state));

    // A second tap closes it, and nothing re-polls while it is shut.
    fire(ball, 'click');
    check('a second tap closes it', sheet.hasAttribute('hidden'));

    // ── a dropped link ──────────────────────────────────────────────────────
    // The panel must not claim "no key" from a link that never answered: the
    // gateway has heard nothing either, and a user sent to pair for that reason
    // would be chasing a problem that does not exist.
    fire(ball, 'click');
    await tick();
    globalThis.fetch = async () => ({
      ok: true,
      json: async () => ({
        ok: true, mode: 'edge', entry: 'dsh.example.com', online: false,
        link: '断开，重试中', detail: 'link closed', paired: true, daysLeft: 40,
      }),
    });
    fire(find(document.body, (node) => node.className === 'dshrb-ghost')[0], 'click');
    await tick();
    const dropped = find(document.body, (node) => node.className === 'dshrb-v');
    check('a dropped link is shown as such', /^断开，重试中 · \d+ ms$/u.test(dropped[0].textContent), dropped[0].textContent);
    check('and the key state is left unknown', dropped[2].textContent === '未知', dropped[2].textContent);
    check('an offline answer lights the dot amber', ball.dataset.state === 'warn', String(ball.dataset.state));

    // ── signing out ─────────────────────────────────────────────────────────
    const signOut = find(document.body, (node) => node.className === 'dshrb-signout')[0];
    fire(signOut, 'click');
    const form = find(document.body, (node) => node.tagName === 'FORM')[0];
    check('sign-out posts a form rather than navigating a GET', form !== undefined && form.submitted === true);
    check('it posts to the one path both gates answer', form.action === '/__logout', String(form.action));
    check('a second press cannot double-submit', signOut.disabled === true);
  } finally {
    Object.assign(globalThis, previous);
  }

  // ── on this machine ───────────────────────────────────────────────────────
  const previousLocal = {
    document: globalThis.document, window: globalThis.window, location: globalThis.location,
    fetch: globalThis.fetch, setInterval: globalThis.setInterval,
  };
  globalThis.document = {
    readyState: 'complete',
    body: element('body'),
    createElement: element,
    getElementById: () => null,
    querySelectorAll: () => [],
    addEventListener: () => {},
  };
  globalThis.window = { addEventListener: () => {}, innerWidth: 1440, innerHeight: 900 };
  globalThis.location = { hostname: '127.0.0.1', host: '127.0.0.1:19387' };
  globalThis.setInterval = () => 0;
  try {
    await import(new URL('public/remote-mobile.js', ROOT).href + '?local=' + Date.now());
    check('no ball over the desktop GUI', find(globalThis.document.body, (node) => node.className === 'dshrb-ball').length === 0);
  } finally {
    Object.assign(globalThis, previousLocal);
  }
}

// ── manifest ────────────────────────────────────────────────────────────────
section('manifest');
{
  const m = JSON.parse(read('public/remote.webmanifest'));
  check('names the app', m.name === 'dsh remote' && m.short_name === 'dsh', `${m.name}/${m.short_name}`);
  check('opens standalone', m.display === 'standalone');
  check('starts at the root so the cookie applies', m.start_url === '/');
  const sizes = m.icons.map((i) => i.sizes);
  check('ships the raster sizes the manifest needs',
    ['192x192', '512x512'].every((s) => sizes.includes(s)), sizes.join(','));
  check('marks a maskable icon', m.icons.some((i) => i.purpose === 'maskable'));
  // 180 is iOS-only and lives on the injected <link>, not in the manifest.
  const { injectMobileShell } = await import(new URL('src/inject.mjs', ROOT).href);
  const head = injectMobileShell('<html><head></head><body></body></html>');
  check('the injected head carries the iOS 180px icon', head.includes('remote-icon-180.png'));
  check('and the manifest link', head.includes('rel="manifest"'));
}



// ── proxy response headers ──────────────────────────────────────────────────
// Kept last because it binds real sockets.
section('proxy');
{
  const { createServer, request } = await import('node:http');
  const { createProxy } = await import(new URL('src/proxy.mjs', ROOT).href);

  // An upstream that answers like dsh does for a document: chunked, because it
  // never computes a length. This is the shape that produced the invalid pair.
  let sawChunked = false;
  const upstream = createServer((req, res) => {
    sawChunked = true;
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.write('<html><head><title>up</title></head><body>hello</body></html>');
    res.end();
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const upstreamPort = upstream.address().port;

  const proxy = createProxy({
    port: upstreamPort,
    authority: `127.0.0.1:${upstreamPort}`,
    cookie: () => undefined,
    tapHtml: (html) => html.replace('</head>', '<meta name="tapped" content="1"></head>'),
  });
  const gateway = createServer((req, res) => proxy.handleHttp(req, res));
  await new Promise((r) => gateway.listen(0, '127.0.0.1', r));
  const gatewayPort = gateway.address().port;

  const result = await new Promise((resolve) => {
    const req = request({ host: '127.0.0.1', port: gatewayPort, path: '/', agent: false, headers: { connection: 'close' } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', (e) => resolve({ error: e.message }));
    req.end();
  });

  check('the upstream really answered chunked', sawChunked && result.headers?.transport === undefined);
  check('the response arrives at all (strict clients used to reject it)',
    result.error === undefined, result.error);
  check('no transfer-encoding is left alongside content-length',
    result.headers?.['transfer-encoding'] === undefined,
    `transfer-encoding=${result.headers?.['transfer-encoding']}`);
  check('content-length matches the rewritten body',
    Number(result.headers?.['content-length']) === Buffer.byteLength(result.body ?? '', 'utf8'),
    `declared=${result.headers?.['content-length']} actual=${Buffer.byteLength(result.body ?? '', 'utf8')}`);
  check('the tap still ran', (result.body ?? '').includes('name="tapped"'));
  check('content-encoding was dropped because the body is now plain text',
    result.headers?.['content-encoding'] === undefined);
  check('the two header names are never both present',
    !(result.headers?.['content-length'] !== undefined && result.headers?.['transfer-encoding'] !== undefined));

  gateway.close();
  upstream.close();
}

// ── proxy protocol edges ────────────────────────────────────────────────────
section('proxy protocol edges');
{
  const { createServer, request, Agent } = await import('node:http');
  const { createProxy } = await import(new URL('src/proxy.mjs', ROOT).href);

  // An upstream that answers the way dsh does for both hit and miss: an
  // unknown path gets a bare 404 with no body at all.
  const upstream = createServer((req, res) => {
    if (req.url === '/exists') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<html><head></head><body>ok</body></html>');
      return;
    }
    if (req.url === '/binary') {
      const payload = Buffer.alloc(2048, 7);
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(payload.length) });
      res.end(payload);
      return;
    }
    res.writeHead(404, { 'content-type': 'text/html' });
    res.end();
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const upstreamPort = upstream.address().port;

  const proxy = createProxy({
    port: upstreamPort,
    authority: `127.0.0.1:${upstreamPort}`,
    cookie: () => undefined,
    tapHtml: (html) => html.replace('</body>', '<!--tapped--></body>'),
  });
  const gateway = createServer((req, res) => proxy.handleHttp(req, res));
  await new Promise((r) => gateway.listen(0, '127.0.0.1', r));
  const gatewayPort = gateway.address().port;

  const hit = (path, { method = 'GET', headers = {} } = {}) =>
    new Promise((resolve) => {
      // agent: false forces a fresh connection. Node's global agent keeps
      // sockets alive by default, and reusing one across these cases made the
      // later probes answer 400 — a harness artefact, not a proxy defect.
      const req = request({ host: '127.0.0.1', port: gatewayPort, path, method, agent: false, headers: { connection: 'close', ...headers } }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8'), bytes: Buffer.concat(chunks).length }));
        res.on('error', (e) => resolve({ error: e.message }));
      });
      req.on('error', (e) => resolve({ error: e.message }));
      req.end();
    });

  const ok = await hit('/exists');
  check('a tapped document: no CL+TE pair', ok.headers['transfer-encoding'] === undefined,
    `te=${ok.headers['transfer-encoding']}`);
  check('a tapped document: the tap ran', (ok.body ?? '').includes('<!--tapped-->'));

  const miss = await hit('/nope');
  check('a bare 404 with no body still answers', miss.error === undefined && miss.status === 404,
    miss.error ?? String(miss.status));
  check('a 404 carries no illegal header pair',
    !(miss.headers?.['content-length'] !== undefined && miss.headers?.['transfer-encoding'] !== undefined));

  const head = await hit('/exists', { method: 'HEAD' });
  check('HEAD answers without a body', head.error === undefined && head.status === 200 && head.bytes === 0,
    head.error ?? `${head.status}/${head.bytes}B`);

  const binary = await hit('/binary');
  check('a non-HTML body passes through untouched', binary.status === 200 && binary.bytes === 2048,
    `${binary.status}/${binary.bytes}B`);
  check('a non-HTML body keeps its declared length',
    binary.bytes === 2048 && binary.headers?.['content-encoding'] === undefined);

  const ranged = await hit('/exists', { headers: { range: 'bytes=0-9' } });
  check('a Range request does not produce an illegal response',
    ranged.error === undefined, ranged.error ?? String(ranged.status));

  const concurrent = await Promise.all(Array.from({ length: 20 }, () => hit('/exists')));
  const good = concurrent.filter((r) => r.status === 200 && !r.error);
  check('20 concurrent requests all succeed', good.length === 20, `${good.length}/20`);

  // Connection reuse is the path a browser actually takes.
  const agent = new Agent({ keepAlive: true, maxSockets: 2 });
  const reused = await Promise.all(Array.from({ length: 6 }, () => new Promise((resolve) => {
    const req = request({ host: '127.0.0.1', port: gatewayPort, path: '/exists', agent }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, bytes: Buffer.concat(chunks).length }));
      res.on('error', (e) => resolve({ error: e.message }));
    });
    req.on('error', (e) => resolve({ error: e.message }));
    req.end();
  })));
  agent.destroy();
  check('keep-alive reuse works', reused.every((r) => r.status === 200 && r.bytes > 0),
    JSON.stringify(reused.map((r) => r.error ?? r.status)));

  gateway.close();
  upstream.close();
}

// ── the path dsh actually carries its RPC over ──────────────────────────────
section('proxy websocket upgrade');
{
  const { createServer } = await import('node:http');
  const { connect } = await import('node:net');
  const { createHash } = await import('node:crypto');
  const { createProxy } = await import(new URL('src/proxy.mjs', ROOT).href);

  // An upstream that performs a real handshake and then echoes one frame.
  let sawUpgrade = false;
  const upstream = createServer((req, res) => { res.writeHead(400); res.end(); });
  upstream.on('upgrade', (req, socket, head) => {
    sawUpgrade = true;
    const key = req.headers['sec-websocket-key'];
    const accept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    if (head.length > 0) socket.write(head);
    socket.on('data', (d) => socket.write(d));   // echo
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const upstreamPort = upstream.address().port;

  const proxy = createProxy({
    port: upstreamPort,
    authority: `127.0.0.1:${upstreamPort}`,
    cookie: () => 'session=injected',
  });
  const gateway = createServer((req, res) => { res.writeHead(404); res.end(); });
  gateway.on('upgrade', (req, socket, head) => proxy.handleUpgrade(req, socket, head));
  await new Promise((r) => gateway.listen(0, '127.0.0.1', r));
  const gatewayPort = gateway.address().port;

  const result = await new Promise((resolve) => {
    const socket = connect(gatewayPort, '127.0.0.1', () => {
      socket.write(
        'GET /api/remote.mux HTTP/1.1\r\n' +
        `Host: 127.0.0.1:${gatewayPort}\r\n` +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        'Sec-WebSocket-Version: 13\r\n' +
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n',
      );
    });
    let data = '';
    socket.on('data', (d) => {
      data += d.toString('latin1');
      if (data.includes('\r\n\r\n') && !data.startsWith('HTTP/1.1 101')) {
        socket.destroy();
        resolve({ handshake: data.split('\r\n')[0], echoed: false });
      }
      if (data.includes('\r\n\r\n') && data.includes('PING-ECHO') === false) {
        // handshake done; send a payload the upstream should echo back
        socket.write('PING-ECHO');
      }
      if (data.includes('PING-ECHO') && data.indexOf('PING-ECHO') !== data.lastIndexOf('PING-ECHO')) {
        socket.destroy();
        resolve({ handshake: data.split('\r\n')[0], echoed: true });
      }
    });
    socket.on('error', (e) => resolve({ handshake: 'ERR ' + e.message, echoed: false }));
    setTimeout(() => { socket.destroy(); resolve({ handshake: data.split('\r\n')[0] || '(timeout)', echoed: data.includes('PING-ECHO') }); }, 6000);
  });

  check('the upgrade reaches the upstream', sawUpgrade);
  check('the client sees 101 Switching Protocols', result.handshake.includes('101'), result.handshake);
  check('bytes flow in both directions after the handshake', result.echoed);

  gateway.close();
  upstream.close();
}

section('large response');
{
  const { createServer, request } = await import('node:http');
  const { createProxy } = await import(new URL('src/proxy.mjs', ROOT).href);

  // A big binary body, the shape of a plugin bundle crossing the gateway.
  const SIZE = 4 * 1024 * 1024;
  const upstream = createServer((req, res) => {
    const payload = Buffer.alloc(SIZE, 0x41);
    res.writeHead(200, { 'content-type': 'application/javascript', 'content-length': String(SIZE) });
    res.end(payload);
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const upstreamPort = upstream.address().port;

  const proxy = createProxy({ port: upstreamPort, authority: `127.0.0.1:${upstreamPort}`, cookie: () => undefined });
  const gateway = createServer((req, res) => proxy.handleHttp(req, res));
  await new Promise((r) => gateway.listen(0, '127.0.0.1', r));
  const gatewayPort = gateway.address().port;

  const got = await new Promise((resolve) => {
    const req = request({ host: '127.0.0.1', port: gatewayPort, path: '/big.js', agent: false }, (res) => {
      let bytes = 0;
      res.on('data', (c) => { bytes += c.length; });
      res.on('end', () => resolve({ status: res.statusCode, bytes, declared: Number(res.headers['content-length']) }));
      res.on('error', (e) => resolve({ error: e.message }));
    });
    req.on('error', (e) => resolve({ error: e.message }));
    req.end();
  });

  check('a 4MB body passes through whole', got.bytes === SIZE, `${got.bytes} of ${SIZE}`);
  check('its declared length is preserved', got.declared === SIZE, String(got.declared));
  check('it is not re-encoded', got.error === undefined, got.error);

  gateway.close();
  upstream.close();
}

// ── the pairing envelope ────────────────────────────────────────────────────
section('pairing envelope');
{
  const { sealAccessKey } = await import(new URL('src/link.mjs', ROOT).href);

  // The two halves run in different runtimes — this one in Node, the other in a
  // Worker — so "they both use PBKDF2 and AES-GCM" is not good enough. This
  // decrypts with the exact derivation `worker/src/pair.ts` performs, which is
  // the only way to know the parameters actually agree.
  const fromB64Url = (text) => Buffer.from(text.replaceAll('-', '+').replaceAll('_', '/'), 'base64');

  async function openLikeTheWorker(code, envelope) {
    const salt = fromB64Url(envelope.salt);
    const iv = fromB64Url(envelope.iv);
    const blob = fromB64Url(envelope.blob);
    if (salt.byteLength < 8 || iv.byteLength !== 12) return null;
    const material = await crypto.subtle.importKey(
      'raw', new TextEncoder().encode(code), 'PBKDF2', false, ['deriveKey'],
    );
    const key = await crypto.subtle.deriveKey(
      { name: 'PBKDF2', hash: 'SHA-256', salt, iterations: 100_000 },
      material,
      { name: 'AES-GCM', length: 256 },
      false,
      ['decrypt'],
    );
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, blob);
    return new TextDecoder().decode(plain);
  }

  const CODE = '482913';
  const ACCESS_KEY = 'K'.repeat(43);
  const envelope = await sealAccessKey(CODE, ACCESS_KEY);

  check('the envelope carries salt, iv and blob',
    ['salt', 'iv', 'blob'].every((k) => typeof envelope[k] === 'string' && envelope[k] !== ''));
  check('the salt is 16 bytes', fromB64Url(envelope.salt).byteLength === 16,
    String(fromB64Url(envelope.salt).byteLength));
  check('the iv is the 12 bytes AES-GCM requires', fromB64Url(envelope.iv).byteLength === 12,
    String(fromB64Url(envelope.iv).byteLength));
  check('the envelope is url-safe base64',
    [envelope.salt, envelope.iv, envelope.blob].every((v) => /^[A-Za-z0-9_-]+$/u.test(v)));
  check('it never contains the key in the clear',
    !JSON.stringify(envelope).includes(ACCESS_KEY), 'access key leaked into the envelope');

  check('the same code opens it', (await openLikeTheWorker(CODE, envelope)) === ACCESS_KEY);

  // A six-digit code is only ~20 bits: the encryption is defence in depth, so
  // the wrong code must fail rather than degrade into something close.
  const wrong = String(Number(CODE) + 1).padStart(6, '0');
  let wrongOpened;
  try {
    wrongOpened = await openLikeTheWorker(wrong, envelope);
  } catch {
    wrongOpened = null;
  }
  check('a wrong code does not open it', wrongOpened !== ACCESS_KEY, String(wrongOpened));

  const other = await sealAccessKey(CODE, ACCESS_KEY);
  check('each pairing uses a fresh salt', other.salt !== envelope.salt);
  check('each pairing uses a fresh iv', other.iv !== envelope.iv);

  check('the Worker derives with the same iteration count',
    read('worker/src/pair.ts').includes('PBKDF2_ITERATIONS = 100_000'));
  check('the Worker treats the code as single-use and time-limited',
    read('worker/src/pair.ts').includes('CODE_TTL_MS') && read('worker/src/pair.ts').includes('CODE_ATTEMPTS'));
  check('the key lifetime is 180 days',
    read('worker/src/pair.ts').includes('180 * 24 * 60 * 60 * 1000'));
}

// ── the heartbeat, and the instruction it carries ───────────────────────────
section('link signalling');
{
  const { startLink, PAIR_SIGNAL } = await import(new URL('src/link.mjs', ROOT).href);

  const edge = await startFakeEdge();
  const send = edge.send;
  const signals = [];
  const statuses = [];
  const beats = [];
  const KEY = 'K'.repeat(43);
  const link = startLink({
    workerUrl: `http://127.0.0.1:${edge.port}`,
    registerSecret: 'S'.repeat(24),
    accessKey: KEY,
    localPort: () => 1,
    // One minute: anything seen before then came from the open handler and not
    // from the interval.
    heartbeatMs: 60_000,
    onStatus: (event) => statuses.push(event),
    onSignal: (signal) => signals.push(signal),
    onBeat: (beat) => beats.push(beat),
    log: () => {},
  });

  try {
    const hello = await edge.next((m) => m.t === 'hello', 'hello frame');
    // The greeting must not carry a key: pairing is the only way one enters the
    // relay object, which is what keeps the 180-day re-authorisation real.
    check('the gateway announces itself without a key',
      hello.t === 'hello' && hello.accessKey === undefined, JSON.stringify(hello));
    // The immediate beat is the whole point: an expired key must be discovered
    // as the link comes up, not one interval later.
    const opening = await edge.next((m) => m.t === 'ping', 'opening heartbeat');
    check('it beats immediately instead of waiting an interval', typeof opening.seq === 'number');
    check('the immediate beat is the first of the sequence', opening.seq === 1, String(opening.seq));

    send({
      t: 'welcome',
      paired: false,
      daysLeft: 0,
      signals: [{ kind: PAIR_SIGNAL, reason: 'expired', expiresAt: 0 }],
    });
    check('the greeting counts as coming online',
      await eventually(() => statuses.some((e) => e.kind === 'up')));
    check('the greeting states the edge has no usable key',
      statuses.find((e) => e.kind === 'up')?.paired === false,
      JSON.stringify(statuses.find((e) => e.kind === 'up')));
    // A socket that has just come up must not have to wait for a beat to learn
    // its key is dead, and the greeting must hand over one instruction, not two:
    // two would spend two prompts from the budget for the same connection.
    check('the greeting carries the instruction with the key state',
      await eventually(() => {
        const up = statuses.find((e) => e.kind === 'up');
        return up !== undefined && Array.isArray(up.signals)
          && up.signals.some((s) => s.kind === PAIR_SIGNAL && s.reason === 'expired');
      }), JSON.stringify(statuses));
    check('and it is not dispatched a second time as a beat signal',
      (await eventually(() => signals.length > 0, 250)) === false, JSON.stringify(signals));

    send({ t: 'pong', echo: 1, ts: Date.now(), paired: false, daysLeft: 0, signals: [{ kind: PAIR_SIGNAL, reason: 'missing', expiresAt: 0 }] });
    check('the heartbeat reply carries instructions',
      await eventually(() => signals.some((s) => s.reason === 'missing')), JSON.stringify(signals));
    check('the reply reports the key state for this side',
      await eventually(() => beats.length > 0 && beats[beats.length - 1].paired === false),
      JSON.stringify(beats));

    // An edge older than this contract omits the field. Absent is not "no key":
    // reading it as false would make the settings page report a pairing problem
    // on every beat.
    send({ t: 'pong', echo: 9, ts: Date.now(), signals: [] });
    check('a reply with no answer leaves the state alone',
      await eventually(() => beats.some((b) => b.paired === undefined)), JSON.stringify(beats));

    // The instruction is withheld once a key exists, and that silence is how
    // the gateway learns a pairing done elsewhere succeeded.
    send({ t: 'pong', echo: 2, ts: Date.now(), paired: true, daysLeft: 180, signals: [] });
    check('a healthy reply says so', await eventually(() => beats.some((b) => b.paired === true)),
      JSON.stringify(beats));
    check('and it carries the remaining life',
      await eventually(() => beats.some((b) => b.daysLeft === 180)), JSON.stringify(beats));

    const before = signals.length;
    send({ t: 'pong', echo: 2, ts: Date.now(), signals: [] });
    check('an empty signal list adds nothing', (await eventually(() => signals.length > before, 250)) === false);

    send({ t: 'pong', echo: 3, ts: Date.now(), signals: [{ kind: 'reload' }] });
    check('an unknown instruction still reaches the host',
      await eventually(() => signals.some((s) => s.kind === 'reload')), JSON.stringify(signals));

    // Pairing: the key must leave sealed under the six digits, and the reply
    // must resolve the promise the caller is waiting on.
    const attempt = link.pair('482913', KEY);
    const frame = await edge.next((m) => m.t === 'pair', 'pairing frame');
    check('pairing sends an envelope, not the key',
      typeof frame.envelope?.blob === 'string' && !JSON.stringify(frame).includes(KEY));
    send({ t: 'paired', expiresAt: Date.now() + 180 * 86_400_000 });
    const result = await attempt;
    check('a successful pairing is reported with its expiry',
      result.ok === true && result.expiresAt > Date.now(), JSON.stringify(result));

    const rejected = link.pair('111111', KEY);
    await edge.next((m) => m.t === 'pair', 'second pairing frame');
    send({ t: 'pair-failed', reason: 'wrong-code' });
    const failure = await rejected;
    check('a rejected pairing reports why', failure.ok === false && failure.reason === 'wrong-code',
      JSON.stringify(failure));
  } finally {
    link.stop();
    edge.close();
  }
}

// ── a link nobody can reach must stop shouting ──────────────────────────────
//
// An unreachable edge used to cost a dial every five seconds, forever — ~17 000
// a day for a machine nobody is standing at. The schedule below is what replaces
// that, and the two things that must keep working are "it comes back on its own"
// and "someone opening a page does not have to wait out the ceiling".
section('link backoff');
{
  const { startLink } = await import(new URL('src/link.mjs', ROOT).href);
  const { retryDelay, createBackoff, MAX_RETRY_MS, NUDGE_MS } = await import(new URL('src/backoff.mjs', ROOT).href);

  check('the first retry waits one base', retryDelay(0, 20, 200) === 20, String(retryDelay(0, 20, 200)));
  check('every further failure doubles it',
    retryDelay(1, 20, 200) === 40 && retryDelay(2, 20, 200) === 80 && retryDelay(3, 20, 200) === 160,
    `${retryDelay(1, 20, 200)},${retryDelay(2, 20, 200)},${retryDelay(3, 20, 200)}`);
  check('and it holds at the ceiling', retryDelay(9, 20, 200) === 200, String(retryDelay(9, 20, 200)));
  // A counter that ran away must not overflow into Infinity: the ceiling is
  // what turns a year of failures into a number the timer can take.
  check('a runaway counter still yields a finite wait', retryDelay(10_000, 20, 200) === 200);
  check('the shipped ceiling is five minutes', MAX_RETRY_MS === 5 * 60_000, String(MAX_RETRY_MS));
  check('success resets the schedule, not the attempt count',
    (() => {
      const backoff = createBackoff({ base: 20, cap: 200 });
      const waited = [backoff.next().delay, backoff.next().delay, backoff.next().delay];
      backoff.reset();
      return waited.join(',') === '20,40,80' && backoff.next().delay === 20
        && backoff.failures === 1;
    })());

  // A port nothing listens on. Every dial fails in milliseconds, so what the
  // test observes is the schedule and nothing else.
  const { createServer } = await import('node:net');
  const probe = createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const deadPort = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));

  const statuses = [];
  const link = startLink({
    workerUrl: `http://127.0.0.1:${deadPort}`,
    registerSecret: 'S'.repeat(24),
    accessKey: 'K'.repeat(43),
    localPort: () => 1,
    // Compressed so the whole schedule runs in under a second: the ratios are
    // the behaviour, the absolute seconds are configuration.
    retryMs: 20,
    maxRetryMs: 160,
    nudgeMs: 100,
    onStatus: (event) => statuses.push(event),
    log: () => {},
  });

  const waits = () => statuses
    .filter((event) => event.kind === 'retrying' && typeof event.retryInMs === 'number')
    .map((event) => event.retryInMs);

  try {
    check('a failed dial reports the wait it chose', await eventually(() => waits().length >= 1),
      JSON.stringify(statuses));
    check('the waits double and then hold at the ceiling',
      await eventually(() => {
        const seen = waits();
        return seen.length >= 5 && seen.slice(0, 5).join(',') === '20,40,80,160,160';
      }, 2000), JSON.stringify(waits()));

    // Nothing else redials: a five-second schedule in disguise would show up as
    // more attempts than the waits it announced.
    const announced = waits().length;
    const dials = statuses.filter((event) => event.kind === 'dialing').length;
    check('it dials once per announced attempt, not in between', dials <= announced + 1,
      `${dials} dials, ${announced} announced waits`);

    // Someone walks up to the settings page: the wait is cut short and the
    // schedule starts over, so a link that recovers is not stuck behind the
    // five-minute ceiling it earned while the laptop was on a plane.
    // The last dial is inside the throttle window, so wait it out first —
    // opening a page two milliseconds after a failed dial is not a new event.
    await new Promise((resolve) => setTimeout(resolve, 130));
    const before = waits().length;
    check('a nudge dials now instead of waiting out the ceiling', link.nudge() === true);
    check('and the schedule starts over from the floor',
      await eventually(() => waits().length > before && waits()[before] === 20, 2000),
      JSON.stringify(waits().slice(before)));
    // The settings page polls while it is open; that must not become the
    // five-second schedule this replaced.
    check('a second nudge straight after is refused', link.nudge() === false);
  } finally {
    link.stop();
  }

  // The same schedule against an edge that answers: a greeting is what makes it
  // recede, because a socket that opens and closes is still "down".
  const edge = await startFakeEdge();
  const drops = [];
  const live = startLink({
    workerUrl: `http://127.0.0.1:${edge.port}`,
    registerSecret: 'S'.repeat(24),
    accessKey: 'K'.repeat(43),
    localPort: () => 1,
    heartbeatMs: 60_000,
    retryMs: 20,
    maxRetryMs: 160,
    nudgeMs: 40,
    onStatus: (event) => drops.push(event),
    log: () => {},
  });
  const liveWaits = () => drops
    .filter((event) => event.kind === 'retrying' && typeof event.retryInMs === 'number')
    .map((event) => event.retryInMs);

  try {
    await edge.next((message) => message.t === 'hello', 'hello frame');
    // One drop with no greeting: the counter reaches 1, so the next wait would
    // be 40 if a greeting did not reset it.
    edge.drop();
    check('a drop without a greeting climbs the schedule',
      await eventually(() => liveWaits().join(',') === '20', 2000), JSON.stringify(liveWaits()));
    await edge.next((message) => message.t === 'hello', 'the redial');
    edge.send({ t: 'welcome', paired: true, daysLeft: 180, signals: [] });
    // The greeting is the reset point.
    edge.drop();
    check('a greeting puts the schedule back to the floor',
      await eventually(() => liveWaits().join(',') === '20,20', 2000), JSON.stringify(liveWaits()));
    check('the nudge throttle is a real interval', NUDGE_MS >= 5000, String(NUDGE_MS));
  } finally {
    live.stop();
    edge.close();
  }

  // What the person actually sees. Driven through the plugin's own snapshot
  // route against a Worker URL nothing answers: "断开，重试中" alone cannot tell
  // a stuck link from one that is waiting out a ceiling, so the wait has to be
  // in the text the settings page renders.
  {
    const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');

    const home = mkdtempSync(join(tmpdir(), 'dshr-backoff-'));
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, 'config.json'), JSON.stringify({
      port: 0,
      accessKey: 'K'.repeat(43),
      relay: { mode: 'off' },
      worker: { url: `http://127.0.0.1:${deadPort}`, registerSecret: 'S'.repeat(24) },
    }));

    const previousHome = process.env.DSH_REMOTE_HOME;
    process.env.DSH_REMOTE_HOME = home;
    const disposers = [];
    try {
      const { routes } = await mountPlugin({ disposers });
      const snapshot = async () => JSON.parse((await call(routes, '/remote/api/config')).body).status;
      /** Poll until the plugin reports a retry, or give up. */
      const retrying = async () => {
        for (let attempt = 0; attempt < 200; attempt += 1) {
          const status = await snapshot();
          if (status.link === '断开，重试中' && /后重试$/u.test(status.linkDetail ?? '')) return status;
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        return await snapshot();
      };
      const status = await retrying();
      check('a dial that cannot connect is reported as retrying',
        status.link === '断开，重试中', JSON.stringify(status));
      check('and the text names the wait, not just the fact of one',
        /5 秒后重试$/u.test(status.linkDetail ?? ''), status.linkDetail);
    } finally {
      for (const dispose of disposers.reverse()) dispose();
      if (previousHome === undefined) delete process.env.DSH_REMOTE_HOME;
      else process.env.DSH_REMOTE_HOME = previousHome;
      rmSync(home, { recursive: true, force: true });
    }
  }
}

// ── from a connection to a dialog ───────────────────────────────────────────
//
// The pieces are covered one by one above; this drives the whole path with the
// real plugin: edge greeting → instruction → the endpoint the GUI polls → a
// prompt, once, and rationed. It is the case that was broken in the field: the
// instruction arrived, the budget was spent before anything was on screen, and
// the dialog never came up.
section('connection to prompt');
{
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { PAIR_SIGNAL } = await import(new URL('src/link.mjs', ROOT).href);

  const edge = await startFakeEdge();
  const home = mkdtempSync(join(tmpdir(), 'dshr-prompt-'));
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, 'config.json'), JSON.stringify({
    // Port 0: this instance only needs a listener the link can dial back to,
    // not a fixed one — a fixed port would collide with a dsh that is running.
    port: 0,
    accessKey: 'K'.repeat(43),
    relay: { mode: 'off' },
    worker: { url: `http://127.0.0.1:${edge.port}`, registerSecret: 'S'.repeat(24) },
  }));

  const previousHome = process.env.DSH_REMOTE_HOME;
  process.env.DSH_REMOTE_HOME = home;

  const disposers = [];
  const { routes } = await mountPlugin({ disposers });

  /** One poll from this machine — the only caller allowed to be prompted. */
  const localPoll = async () => JSON.parse((await call(routes, '/remote/api/pair-state', {
    headers: { host: '127.0.0.1:8787' },
    socket: { remoteAddress: '127.0.0.1' },
  })).body);

  /** One poll from somewhere else — a LAN browser or a relayed request. */
  const remotePoll = async () => JSON.parse((await call(routes, '/remote/api/pair-state', {
    headers: { host: '192.168.1.9:8787' },
    socket: { remoteAddress: '192.168.1.9' },
  })).body);

  /** Wait until the gateway has recorded an instruction, without spending one. */
  const waitForInstruction = async (previousAt) => {
    for (let attempt = 0; attempt < 150; attempt += 1) {
      const snapshot = JSON.parse((await call(routes, '/remote/api/config')).body);
      const pair = snapshot.status.pair;
      if (pair !== undefined && pair !== null && pair.at !== previousAt) return pair;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error('the instruction never arrived');
  };

  try {
    // The gateway announces itself; only then may the edge answer.
    await edge.next((message) => message.t === 'hello', 'hello frame');
    const greeting = {
      t: 'welcome',
      paired: false,
      daysLeft: 0,
      signals: [{ kind: PAIR_SIGNAL, reason: 'missing', expiresAt: 0 }],
    };
    edge.send(greeting);

    const first = await waitForInstruction(0);
    check('a connection without a key arms the prompt', first.reason === 'missing', JSON.stringify(first));
    // Nothing has polled yet, so nothing has been spent: the first poll is what
    // hands the dialog over.
    const opened = await localPoll();
    check('the first poll is handed the prompt',
      opened.needed === true && opened.reason === 'missing', JSON.stringify(opened));
    // The page is reloaded — same instruction, so no second dialog and no second
    // charge against the quota.
    const reloaded = await localPoll();
    check('a reload is not handed it again', reloaded.needed === false, JSON.stringify(reloaded));

    // A caller that is not on this machine never gets the prompt, and never
    // spends the quota the machine itself needs.
    const away = await remotePoll();
    check('a remote caller is never handed the prompt',
      away.needed === false && away.local === false, JSON.stringify(away));

    // The link reconnects and the edge still holds no key: that is a new
    // instruction, and the prompt comes up again — the "on first connect" case.
    edge.send(greeting);
    const second = await waitForInstruction(first.at);
    check('a reconnect arms the prompt again', second.at !== first.at, JSON.stringify(second));
    const again = await localPoll();
    check('so it is handed out again', again.needed === true, JSON.stringify(again));

    // Third time inside ten minutes: refused, but the instruction keeps
    // standing so the settings page can still show it.
    edge.send(greeting);
    const third = await waitForInstruction(second.at);
    const refused = await localPoll();
    check('a third prompt inside the window is refused', refused.needed === false, JSON.stringify(refused));
    check('and the refusal names when a slot frees',
      refused.retryAt > Date.now(), JSON.stringify(refused));
    const snapshot = JSON.parse((await call(routes, '/remote/api/config')).body);
    check('the settings page still states the condition',
      snapshot.status.pair !== null && snapshot.status.pair.reason === 'missing',
      JSON.stringify(snapshot.status.pair));
    check('and it is the same instruction the refusal was about',
      snapshot.status.pair.at === third.at);
  } finally {
    for (const dispose of disposers.reverse()) dispose();
    edge.close();
    if (previousHome === undefined) delete process.env.DSH_REMOTE_HOME;
    else process.env.DSH_REMOTE_HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  }
}

process.exit(report() ? 0 : 1);
