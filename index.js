/**
 * dsh-remote — the remote-access surface for this machine.
 *
 * What it adds to a running dsh:
 *
 *   1. A LAN/public listener that serves the same GUI this process already
 *      serves on loopback, so a phone sees the identical workspaces and
 *      transcripts rather than a second, thinner view of them.
 *   2. The mobile shell mounted into that GUI (via `webServer.tapIndex`, so the
 *      local GUI benefits too).
 *   3. An outbound tunnel to a relay the user configures from the settings page,
 *      which is what makes the machine reachable from outside its network.
 *   4. An access key that gates every request; without it — and without this
 *      plugin — there is no entry point at all.
 *
 * The listener is a second HTTP server on `0.0.0.0`, not a modification of
 * dsh's own: that one deliberately binds loopback and refuses `--host 0.0.0.0`.
 */

import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { networkInterfaces } from "node:os";
import { basename, extname } from "node:path";
import { existsSync, readFileSync } from "node:fs";

import { createProxy } from "./src/proxy.mjs";
import { injectMobileShell } from "./src/inject.mjs";
import { startTunnel } from "./src/tunnel.mjs";
import { ensureCloudflared, startQuickTunnel } from "./src/cloudflare.mjs";
import { readAuthSecret, signSessionCookie } from "./src/dsh.mjs";
import { authorize, clearRemoteCookie, mintRemoteCookie, remoteCookieAttributes } from "./src/config.mjs";
import { remoteStatus } from "./src/status.mjs";
import { readStore, rotateAccessKey, writeStore } from "./src/store.mjs";
import { ensureKeyLogin } from "./src/ssh-setup.mjs";
import { computeShellVersion, fetchEdgeStatus, normalizeWorkerUrl, PAIR_SIGNAL, publishShellVersion, startLink, unpairEdge } from "./src/link.mjs";
import { renderConfigPage } from "./src/config-page.mjs";
import { createPairState } from "./src/pair-state.mjs";
import { delayText } from "./src/backoff.mjs";
import QRCode from "qrcode";
import { renderUnlock, renderSignOut } from "./src/ui.mjs";

/** Stable Cordis plugin name. */
export const name = "dsh-remote";

/**
 * The GUI's own carrier must exist before this plugin can proxy to it, and the
 * two query services drive project discovery: every session records its `cwd`,
 * and a workspace owns every session whose canonical directory matches. Listing
 * both is what closes the gap between what the GUI shows and what has history.
 */
export const inject = ["webServer", "sessionQuery", "workspaceRegistry"];

/**
 * Interface name prefixes that never reach a phone on the same network.
 *
 * A VPN tunnel or a container bridge has an IPv4 address too, and it is
 * usually enumerated before the Wi-Fi one — which is how a QR code ends up
 * encoding an address that only exists inside this machine.
 */
const VIRTUAL_INTERFACE = /^(utun|ipsec|bridge|awdl|llw|vmenet|docker|veth|tap|tun|gif|stf|ap\d|p2p|anpi)/iu;

/** Rank a real interface ahead of an unknown one: en0 is Wi-Fi or Ethernet. */
function interfaceRank(name) {
  if (/^en\d+$/u.test(name)) return 0;
  if (/^(eth|wlan)\d+$/u.test(name)) return 1;
  return 2;
}

function lanAddresses() {
  const out = [];
  for (const [name, ifaces] of Object.entries(networkInterfaces())) {
    if (VIRTUAL_INTERFACE.test(name)) continue;
    for (const iface of ifaces ?? []) {
      if (iface.family !== "IPv4" || iface.internal) continue;
      if (iface.address.startsWith("169.254.")) continue;
      if (iface.address.startsWith("198.18.") || iface.address.startsWith("198.19.")) continue;
      out.push({ name, address: iface.address });
    }
  }
  // Real adapters first, so a phone gets the address it can actually reach.
  out.sort((a, b) => interfaceRank(a.name) - interfaceRank(b.name) || a.name.localeCompare(b.name));
  return out;
}

function html(res, status, body) {
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store, no-transform",
  });
  res.end(body);
}

function text(res, status, body) {
  res.writeHead(status, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
  res.end(body);
}

/**
 * Static files shipped with the plugin, served by the host.
 *
 * This half runs inside dsh, whose own web server knows nothing about these
 * paths — without explicit routes the manifest and the icons answer 404 and
 * the installed app has no name and no icon on the home screen.
 */
const ASSETS = new Map([
  ["/remote.webmanifest", "remote.webmanifest"],
  ["/remote.svg", "remote.svg"],
  ["/remote-icon-180.png", "remote-icon-180.png"],
  ["/remote-icon-192.png", "remote-icon-192.png"],
  ["/remote-icon-512.png", "remote-icon-512.png"],
  // The pages this plugin renders itself — unlock, sign-out, the settings page —
  // link these. Without the routes they fall through to dsh and 404, so a LAN
  // visitor without a key used to get the unlock page as unstyled text.
  ["/remote.css", "remote.css"],
  ["/remote-theme.css", "remote-theme.css"],
  ["/remote.js", "remote.js"],
]);

const ASSET_TYPES = new Map([
  [".webmanifest", "application/manifest+json; charset=utf-8"],
  [".svg", "image/svg+xml; charset=utf-8"],
  [".png", "image/png"],
  [".js", "text/javascript; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
]);

/** Read once per process: these ship with the plugin and never change while it runs. */
const ASSET_CACHE = new Map();

/**
 * The pairing prompt script.
 *
 * A file of its own rather than an inline blob, because two tracks load it: the
 * document this host serves, and the plugin's client bundle when it applies.
 * Either can be the one that runs — a window can fetch its document before this
 * plugin's HTML tap is registered at boot — and the script latches itself, so
 * both loading it is harmless.
 */
const PROMPT_ROUTE = "/remote/pair-prompt.js";

function servePromptScript(res) {
  let body = ASSET_CACHE.get("pair-prompt.js");
  if (body === undefined) {
    try {
      body = readFileSync(new URL("./public/pair-prompt.js", import.meta.url));
    } catch {
      body = null;
    }
    ASSET_CACHE.set("pair-prompt.js", body);
  }
  if (body === null) {
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
    res.end("dsh-remote: pairing prompt missing\n");
    return;
  }
  res.writeHead(200, {
    // `no-store`, not `no-cache`: this file changes whenever the plugin does,
    // and a browser that has nothing to revalidate against has no way to notice.
    "cache-control": "no-store",
    "content-type": "text/javascript; charset=utf-8",
    "content-length": String(body.byteLength),
  });
  res.end(body);
}

function serveAsset(res, file) {
  let body = ASSET_CACHE.get(file);
  if (body === undefined) {
    try {
      body = readFileSync(new URL(`./public/${file}`, import.meta.url));
    } catch {
      body = null;
    }
    ASSET_CACHE.set(file, body);
  }
  if (body === null) {
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
    res.end("dsh-remote: asset missing\n");
    return;
  }
  res.writeHead(200, {
    "content-type": ASSET_TYPES.get(extname(file)) ?? "application/octet-stream",
    "cache-control": "no-cache",
    "content-length": String(body.byteLength),
  });
  res.end(body);
}

function readFormBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    let bytes = 0;
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    req.on("data", (chunk) => {
      bytes += chunk.length;
      if (bytes > 64 * 1024) {
        // Settle before destroying: the handler must not stay pending forever.
        done("");
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => done(Buffer.concat(chunks).toString("utf8")));
    req.on("error", () => done(""));
    req.on("close", () => done(""));
  });
}

/**
 * Mount the remote-access surface.
 *
 * @param {import("@deepseek-ai/cordis").Context} ctx - the plugin context.
 */
export function apply(ctx) {
  const log = (message) => ctx.logger?.info?.(`dsh-remote: ${message}`);

  /** @type {{stop: () => void} | undefined} */
  let tunnel;
  /** @type {{stop: () => void} | undefined} */
  let publicTunnel;
  let tunnelGeneration = 0;
  /** @type {{stop: () => void, isUp: () => boolean} | undefined} */
  let link;

  /** The signing secret is durable; read it once per process, not per request. */
  let cachedSecret;
  const authSecret = () => {
    if (cachedSecret === undefined) cachedSecret = readAuthSecret();
    return cachedSecret;
  };

  /**
   * The edge's standing instruction, if any.
   *
   * A getter rather than a field so `status` stays one flat object that the
   * settings snapshot and `/remote/healthz` can both spread, while the state
   * machine below owns the identity stamp.
   */
  const pairState = createPairState();

  /** Live runtime state reported on the settings page. */
  const status = {
    gateway: "未启动",
    tunnel: "未启动",
    publicUrl: undefined,
    error: undefined,
    // The outbound link to the Worker is the only public path now: nothing on
    // this machine accepts an inbound connection any more.
    worker: "未配置",
    workerUrl: undefined,
    link: "未启动",
    linkDetail: undefined,
    /** Whether the edge holds a key it will accept, as the edge last said. */
    paired: false,
    daysLeft: 0,
    /** @type {{reason: "missing" | "expired", at: number} | undefined} */
    get pair() {
      return pairState.value ?? undefined;
    },
  };

  /** The GUI port is only known after the web server binds. */
  const guiPort = () => ctx.webServer?.port;
  const guiAuthority = () => {
    const port = guiPort();
    return port === undefined ? "127.0.0.1" : `127.0.0.1:${port}`;
  };

  const proxy = createProxy({
    port: guiPort,
    authority: guiAuthority,
    cookie: () => {
      const port = guiPort();
      if (port === undefined) return undefined;
      return signSessionCookie(`127.0.0.1:${port}`, authSecret(), { days: readStore().cookieDays });
    },
    tapHtml: injectMobileShell,
    onUpgradeError: (error) => log(`websocket relay error: ${error.message}`),
  });

  /** Settings page, shared by the local GUI and the public listener. */
  async function settingsPage(req, res) {
    if (req.method === "POST") {
      const form = new URLSearchParams(await readFormBody(req));
      applySettings({
        mode: form.get("mode"),
        host: form.get("host"),
        user: form.get("user"),
        password: form.get("password"),
        sshPort: form.get("sshPort"),
        remotePort: form.get("remotePort"),
        workerUrl: form.get("workerUrl"),
        workerRegisterSecret: form.get("workerRegisterSecret"),
      });
    }
    let projects;
    try {
      projects = await discoverProjects();
    } catch {
      // The page must still render if discovery is unavailable.
      projects = undefined;
    }
    html(res, 200, renderConfigPage({
      store: readStore(),
      status: { ...status, lanUrls: lanUrls() },
      projects,
    }));
  }

  function lanUrls() {
    const store = readStore();
    return lanAddresses().map((iface) => `http://${iface.address}:${store.port}`);
  }

  /**
   * Directories that have session history but no workspace entry.
   *
   * The GUI sidebar lists workspaces, not directories with history, so a
   * project the registry never learned about is invisible on the phone even
   * though its transcripts are there. Both sides come from the same source:
   * every session header carries its `cwd`.
   */
  async function discoverProjects() {
    const records = await ctx.sessionQuery.listSessions();
    const counts = new Map();
    for (const record of records) {
      const cwd = record.header?.cwd;
      if (typeof cwd !== "string" || cwd === "") continue;
      counts.set(cwd, (counts.get(cwd) ?? 0) + 1);
    }

    const workspaces = ctx.workspaceRegistry.list();
    const owned = new Set(workspaces.map((workspace) => workspace.path));

    // `sessionIds` is already filtered by the canonical-cwd index, so this is
    // the count the sidebar shows, not a count we derived ourselves.
    const registered = [];
    for (const workspace of workspaces) {
      let present = true;
      try {
        present = (await workspace.status()) === "ok";
      } catch {
        // A registry read must never be the reason this whole endpoint fails.
        present = true;
      }
      registered.push({
        path: workspace.path,
        title: workspace.title,
        sessions: workspace.sessionIds.length,
        present,
      });
    }
    registered.sort((a, b) => b.sessions - a.sessions);

    const missing = [];
    const vanished = [];
    for (const [cwd, sessions] of counts) {
      if (owned.has(cwd)) continue;
      const entry = { path: cwd, title: basename(cwd), sessions };
      // History outlives the directory. `workspaceRegistry.create` canonicalizes
      // through realpath and rejects a path that is gone, so offering it as
      // "register this" produces a button that can only fail. It is a different
      // situation from an unregistered project and needs to read differently.
      if (existsSync(cwd)) missing.push(entry);
      else vanished.push(entry);
    }
    missing.sort((a, b) => b.sessions - a.sessions);
    vanished.sort((a, b) => b.sessions - a.sessions);

    return {
      total: counts.size,
      registered,
      missing,
      vanished,
      orphaned: registered.filter((item) => item.present === false).length,
    };
  }

  /**
   * Register every discovered directory as a workspace.
   *
   * `workspaceRegistry.create` canonicalizes through `fs.realpath` and is
   * idempotent, so a path that already has a workspace is a no-op and a path
   * whose directory is gone rejects on its own. Sessions attach automatically:
   * `Workspace.sessionIds` is filtered by the canonical-cwd index, so the
   * transcripts appear without an explicit attach call.
   */
  async function syncProjects() {
    const { missing } = await discoverProjects();
    const added = [];
    const failed = [];
    // `missing` already excludes directories that no longer exist, so every
    // entry here is one realpath will accept.
    for (const item of missing) {
      try {
        await ctx.workspaceRegistry.create(item.path, item.title);
        added.push(item.title);
      } catch (error) {
        failed.push(`${item.title}: ${error.message}`);
      }
    }
    return { added, failed };
  }

  /**
   * The LAN addresses paired with the adapter they came from.
   *
   * A machine with a VPN or a container runtime has several IPv4 addresses and
   * only one of them is reachable from a phone, so the name is what lets the
   * user tell which code to scan.
   */
  function lanInterfaces() {
    const store = readStore();
    return lanAddresses().map((iface) => ({ name: iface.name, url: `http://${iface.address}:${store.port}` }));
  }

  /** The shape the settings page and the in-GUI settings section both read. */
  function snapshot() {
    const store = readStore();
    return {
      port: store.port,
      accessKey: store.accessKey,
      relay: { ...store.relay, password: store.relay.password === "" ? "" : "***" },
      // Same masking rule as the SSH password: the secret never travels back
      // to a browser, and an empty field on save means "keep the stored one".
      worker: {
        url: store.worker.url,
        registerSecret: store.worker.registerSecret === "" ? "" : "***",
      },
      status: { ...status },
      /**
       * The edge's standing instruction, or null.
       *
       * `status` already carries it, but as a nested optional that every reader
       * would have to unwrap; the settings surface and the pairing dialog both
       * want the plain answer.
       */
      pair: status.pair ?? null,
      lanUrls: lanUrls(),
      lanInterfaces: lanInterfaces(),
      autoSyncProjects: readStore().autoSyncProjects === true,
    };
  }

  /**
   * Apply one settings payload from either surface.
   *
   * @param {Record<string, unknown>} input - `mode`, `host`, `user`, `password`,
   *   `sshPort`, `remotePort`. An empty `password` keeps the stored one, which is
   *   what makes the form safe to re-submit after the password has been cleared.
   */
  function applySettings(input) {
    const store = readStore();
    const text = (value) => (typeof value === "string" ? value.trim() : "");
    const port = (value, fallback) => {
      const parsed = Number(value);
      return Number.isInteger(parsed) && parsed > 0 && parsed <= 65535 ? parsed : fallback;
    };
    const relay = {
      mode: ["off", "ssh", "cloudflare"].includes(input.mode) ? input.mode : "off",
      host: text(input.host),
      user: text(input.user),
      sshPort: port(input.sshPort, 22),
      remotePort: port(input.remotePort, store.port),
    };
    const password = text(input.password);
    if (password !== "") relay.password = password;

    const worker = { ...store.worker };
    if (input.workerUrl !== undefined) worker.url = normalizeWorkerUrl(input.workerUrl);
    // The masked value never comes back from the browser as plaintext, so an
    // empty field keeps whatever is on disk rather than clearing the secret.
    const registerSecret = text(input.workerRegisterSecret);
    if (registerSecret !== "" && registerSecret !== "***") worker.registerSecret = registerSecret;

    const patch = { relay, worker };
    if (typeof input.autoSyncProjects === "boolean") patch.autoSyncProjects = input.autoSyncProjects;
    writeStore(patch);
    restartTunnel();
    // The link is driven by the Worker settings alone, so re-dial whenever they
    // change — a new URL or secret must not wait for the next process restart.
    restartLink();
    return snapshot();
  }

  function json(res, status, body) {
    const payload = JSON.stringify(body);
    res.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    });
    res.end(payload);
  }

  // ── the mobile shell, mounted into dsh's own index ────────────────────────
  ctx.effect(
    () => ctx.webServer.tapIndex(injectMobileShell),
    "dsh-remote: mobile shell",
  );

  // ── settings, reachable from the local GUI ────────────────────────────────
  ctx.effect(
    () => ctx.webServer.register({ kind: "exact", path: "/remote/config", handler: settingsPage }),
    "dsh-remote: settings route",
  );

  // The same settings as JSON, for the in-GUI settings section. Both surfaces
  // go through `applySettings`, so a change made in either one is identical.
  /**
   * Render one QR code as SVG.
   *
   * The phone has to open a URL containing a 43-character access key. Typing
   * that is the worst part of pairing, so the server draws the code and the
   * client only has to display it. Rendering here rather than in the browser
   * is deliberate: the client half is served as plain JavaScript by the
   * module loader and cannot import a package, while the host can.
   */
  async function apiQr(req, res) {
    if (req.method !== "GET") {
      json(res, 405, { error: "method not allowed" });
      return;
    }
    const url = new URL(req.url ?? "/", "http://dsh-remote.invalid");
    const value = url.searchParams.get("text") ?? "";
    if (value === "" || value.length > 2048) {
      text(res, 400, "text query parameter required (1..2048 chars)\n");
      return;
    }
    try {
      const svg = await QRCode.toString(value, {
        type: "svg",
        margin: 1,
        width: 240,
        errorCorrectionLevel: "M",
        color: { light: "#ffffff", dark: "#000000" },
      });
      res.writeHead(200, { "content-type": "image/svg+xml; charset=utf-8", "cache-control": "no-store" });
      res.end(svg);
    } catch (error) {
      text(res, 500, `qr: ${error.message}\n`);
    }
  }

  /** Attach project discovery without letting a failure break the whole reply. */
  async function withProjects(payload) {
    try {
      payload.projects = await discoverProjects();
    } catch (error) {
      payload.projects = { total: 0, missing: [], error: error.message };
    }
    return payload;
  }

  async function apiConfig(req, res) {
    if (req.method === "GET") {
      // Opening the settings page is someone waiting for an answer from the
      // edge. Pull the next dial forward rather than letting a backoff keep
      // them looking at "断开，重试中" for minutes.
      wakeLink("settings page");
      json(res, 200, await withProjects(snapshot()));
      return;
    }
    if (req.method === "POST") {
      let parsed = {};
      try {
        parsed = JSON.parse(await readFormBody(req));
      } catch {
        json(res, 400, { error: "body must be JSON" });
        return;
      }
      json(res, 200, await withProjects(applySettings(parsed)));
      return;
    }
    json(res, 405, { error: "method not allowed" });
  }

  /**
   * Register every directory that has history but no workspace entry.
   *
   * Explicit and user-triggered on purpose: this writes the durable workspace
   * registry, which is the user's own state, so it should never happen as a
   * side effect of opening a settings page.
   */
  async function apiSync(req, res) {
    if (req.method !== "POST") {
      json(res, 405, { error: "method not allowed" });
      return;
    }
    let result;
    try {
      result = await syncProjects();
    } catch (error) {
      json(res, 500, { error: error.message });
      return;
    }
    const payload = await withProjects(snapshot());
    payload.synced = result;
    json(res, 200, payload);
  }

  async function apiRotate(req, res) {
    if (req.method !== "POST") {
      json(res, 405, { error: "method not allowed" });
      return;
    }
    rotateAccessKey();
    restartTunnel();
    // The edge still holds the key we just replaced. Dropping it forces a
    // re-pair instead of leaving the settings page reporting a key that no
    // longer matches anything here.
    const store = readStore();
    const dropped = await unpairEdge({ workerUrl: store.worker.url, registerSecret: store.worker.registerSecret });
    // The next heartbeat would say the same thing, but the user just made this
    // happen — waiting 30 s to admit it reads as the rotation having failed.
    if (dropped.ok) notePairRequired("missing", true);
    json(res, 200, snapshot());
  }

  ctx.effect(
    () => ctx.webServer.register({ kind: "exact", path: "/remote/api/config", handler: apiConfig }),
    "dsh-remote: config api",
  );
  /**
   * The edge's own view of this gateway, for the settings surface.
   *
   * The plugin can only report whether *its* socket is up. The Worker answers a
   * different question — has it heard a heartbeat recently — and the two can
   * disagree in exactly the situations worth diagnosing. Reading it costs one
   * request through Cloudflare, so it is fetched on demand rather than polled.
   */
  async function apiEdge(req, res) {
    // The diagnostics panel is the one place a person goes to find out why the
    // link is down, so it is also the right moment to retry rather than report.
    wakeLink("edge diagnostics");
    const store = readStore();
    const edge = await fetchEdgeStatus({
      workerUrl: store.worker.url,
      registerSecret: store.worker.registerSecret,
    });
    json(res, 200, {
      ...edge,
      workerUrl: store.worker.url,
      link: status.link,
      linkDetail: status.linkDetail,
      shell: status.shell,
    });
  }

  ctx.effect(
    () => ctx.webServer.register({ kind: "exact", path: "/remote/api/rotate", handler: apiRotate }),
    "dsh-remote: rotate api",
  );

  /**
   * The one question the status ball on a phone asks.
   *
   * Registered on both listeners, like the pairing endpoints: the ball is
   * mounted on any page that did not come from loopback, and only the listener
   * that answered can see which socket the request arrived on — see
   * `src/status.mjs`.
   *
   * Cheap by design: everything it reports is already in memory or inside the
   * cookie this request carried, so opening the panel costs one relayed request
   * and no storage operation. Opening it is also a person asking "is the link
   * back?", which is why this nudges the supervisors.
   */
  async function apiStatus(req, res) {
    if (req.method !== "GET") {
      json(res, 405, { error: "method not allowed" });
      return;
    }
    // Tapping the ball is someone asking whether the link is back. One dial,
    // rate-limited inside the supervisor, is cheaper than the wrong answer.
    wakeLink("status request");
    const store = readStore();
    const decision = authorize(req, store.accessKey);
    json(res, 200, remoteStatus({
      request: req,
      store,
      runtime: status,
      via: decision.via,
      expiresAt: decision.expiresAt,
      online: link?.isUp() === true,
    }));
  }

  /**
   * Sign this device out of the gateway's own cookie.
   *
   * The LAN and tunnel half of signing out. Through the Cloudflare Worker the
   * session belongs to the edge, which answers `/__logout` itself before a
   * request can reach this listener.
   *
   * Both paths are registered deliberately. The ball posts to `/__logout`
   * everywhere — one destination that the edge handles natively and this
   * listener answers as an alias — because a button that has to know which gate
   * it is behind is a button that quietly does nothing when it guesses wrong.
   *
   * POST only: a GET that cleared the cookie would be a CSRF target, since any
   * page could sign the user out with an `<img>` tag. GET shows one button
   * instead, which is still reachable from a phone with no dev tools.
   */
  function signOut(req, res) {
    if (req.method === "POST") {
      res.writeHead(303, {
        location: "/",
        "set-cookie": clearRemoteCookie(),
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
      });
      res.end();
      return;
    }
    html(res, 200, renderSignOut({
      days: readStore().cookieDays,
      action: String(req.url ?? "/remote/logout").split("?")[0],
    }));
  }

  ctx.effect(
    () => ctx.webServer.register({ kind: "exact", path: "/remote/api/status", handler: apiStatus }),
    "dsh-remote: status api",
  );
  for (const route of ["/remote/logout", "/__logout"]) {
    ctx.effect(
      () => ctx.webServer.register({ kind: "exact", path: route, handler: signOut }),
      `dsh-remote: sign out ${route}`,
    );
  }
  /**
   * Pair this gateway with the edge using the six-digit code shown there.
   *
   * The access key leaving this process is sealed under that code, so even this
   * side never puts the secret on the wire in the clear.
   */
  async function apiPair(req, res) {
    if (req.method !== "POST") {
      json(res, 405, { error: "method not allowed" });
      return;
    }
    let body;
    try {
      body = JSON.parse(await readFormBody(req));
    } catch {
      json(res, 400, { error: "body must be JSON" });
      return;
    }
    const code = String(body.code ?? "").replace(/\D/gu, "").slice(0, 6);
    if (code.length !== 6) {
      json(res, 400, { ok: false, reason: "bad-code", error: "配对码是站点的 6 位数字" });
      return;
    }
    if (link === undefined || link.isUp() !== true) {
      json(res, 409, { ok: false, reason: "link-down", error: "链路还没连上远端，稍等再试" });
      return;
    }

    const result = await link.pair(code, readStore().accessKey);
    if (result.ok) {
      status.paired = true;
      status.daysLeft = Math.max(0, Math.ceil(((result.expiresAt ?? 0) - Date.now()) / 86_400_000));
      // The instruction that produced this dialog is now satisfied. Clearing it
      // here rather than waiting for the next beat is what closes the dialog
      // the moment the edge accepts the code.
      clearPairRequired();
      log(`paired with the edge; key valid for ${status.daysLeft} days`);
    } else {
      log(`pairing failed: ${result.reason}`);
    }
    json(res, result.ok ? 200 : 400, result);
  }

  /**
   * The one question the pairing watcher in the GUI asks.
   *
   * Deliberately separate from `/remote/api/config`, which walks the project
   * registry: this is polled from every open GUI, so it must stay tiny. It is
   * also the only place that answers "may this window prompt?" — the code is
   * displayed on the phone it would be typed from, so only the machine itself
   * gets the dialog. Everywhere else the same state still shows in the settings
   * section, where it can be read without being interrupted.
   * The prompt itself is rationed inside `pairState.answer`, not here: the
   * instruction comes from the far end, so the far end must not get to decide
   * how often it may raise a dialog on this machine. It is also charged to the
   * machine rather than to a browser tab, so reloading cannot buy a fresh
   * allowance.
   */
  async function apiPairState(req, res) {
    const store = readStore();
    const local = authorize(req, store.accessKey).via === "loopback";
    // `?peek=1` answers the same question without taking the prompt, so a
    // diagnostic can report readiness without swallowing the one hand-out the
    // instruction gets.
    const peek = new URL(req.url ?? "/", "http://dsh-remote.invalid").searchParams.get("peek") === "1";
    json(res, 200, {
      ...pairState.answer({ local, peek }),
      link: status.link,
      paired: status.paired === true,
      daysLeft: status.daysLeft ?? 0,
    });
  }

  ctx.effect(
    () => ctx.webServer.register({ kind: "exact", path: "/remote/api/pair", handler: apiPair }),
    "dsh-remote: pair api",
  );
  ctx.effect(
    () => ctx.webServer.register({ kind: "exact", path: "/remote/api/pair-state", handler: apiPairState }),
    "dsh-remote: pair state api",
  );
  ctx.effect(
    () => ctx.webServer.register({ kind: "exact", path: "/remote/api/edge", handler: apiEdge }),
    "dsh-remote: edge status api",
  );
  ctx.effect(
    () => ctx.webServer.register({ kind: "exact", path: "/remote/api/sync", handler: apiSync }),
    "dsh-remote: project sync api",
  );
  ctx.effect(
    () => ctx.webServer.register({ kind: "exact", path: "/remote/api/qr", handler: apiQr }),
    "dsh-remote: qr api",
  );
  // The prompt script: one file, loaded by the document the host serves and by
  // the plugin's client bundle when it applies.
  ctx.effect(
    () => ctx.webServer.register({ kind: "exact", path: PROMPT_ROUTE, handler: (req, res) => servePromptScript(res) }),
    "dsh-remote: pairing prompt script",
  );

  // The manifest and icons the PWA metadata points at. Without these routes the
  // browser gets dsh's GUI index for every one of them.
  for (const route of ASSETS.keys()) {
    ctx.effect(
      () => ctx.webServer.register({
        kind: "exact",
        path: route,
        handler: (req, res) => serveAsset(res, ASSETS.get(route)),
      }),
      `dsh-remote: asset ${route}`,
    );
  }

  // ── the public listener ───────────────────────────────────────────────────
  const server = createServer(async (req, res) => {
    try {
      const store = readStore();
      const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "dsh-remote.invalid"}`);
      const path = url.pathname;

      const decision = authorize(req, store.accessKey);
      if (decision.ok === false) {
        if (path === "/" || path === "/index.html") {
          // Never render the settings page here: it embeds the access key, which
          // would hand the key to the very requests it is meant to reject.
          html(res, 401, renderUnlock({ days: store.cookieDays }));
          return;
        }
        text(res, 401, "dsh-remote: unauthorized. Open the URL printed by the plugin, or add ?k=<access-key>.\n");
        return;
      }

      // Anyone who got this far is either on this machine's LAN or arrived
      // through a tunnel that is already working. A phone opening the page is
      // the strongest "someone wants in" signal there is, so it is also the
      // best moment to stop waiting out a backoff. The supervisor throttles it.
      wakeLink("gateway request");

      if (decision.via === "key") {
        res.writeHead(303, {
          location: path + url.search.replace(/[?&]k=[^&]*/u, "").replace(/^&/u, "?"),
          "set-cookie": `${mintRemoteCookie(store.accessKey, store.cookieDays)}; ${remoteCookieAttributes(store.cookieDays)}`,
          "cache-control": "no-store",
          "referrer-policy": "no-referrer",
        });
        res.end();
        return;
      }

      if (path === "/remote/config") {
        await settingsPage(req, res);
        return;
      }
      if (path === "/remote/api/config") {
        await apiConfig(req, res);
        return;
      }
      if (path === "/remote/api/rotate") {
        await apiRotate(req, res);
        return;
      }
      if (path === "/remote/api/sync") {
        await apiSync(req, res);
        return;
      }
      // Pairing is offered on this listener too: a LAN browser is the same
      // person at the same machine, and without these the settings section
      // reached over the LAN would show a button that only 404s.
      if (path === "/remote/api/pair") {
        await apiPair(req, res);
        return;
      }
      if (path === "/remote/api/pair-state") {
        await apiPairState(req, res);
        return;
      }
      if (path === "/remote/api/qr") {
        await apiQr(req, res);
        return;
      }
      // The status ball's two endpoints. Both are authorised above, so a phone
      // that already got in can read its own state and leave; anything else
      // still hits the unlock page.
      if (path === "/remote/api/status") {
        await apiStatus(req, res);
        return;
      }
      if (path === "/remote/logout" || path === "/__logout") {
        signOut(req, res);
        return;
      }
      if (path === PROMPT_ROUTE) {
        servePromptScript(res);
        return;
      }
      if (ASSETS.has(path)) {
        serveAsset(res, ASSETS.get(path));
        return;
      }
      if (path === "/remote/rotate") {
        if (req.method === "POST") {
          rotateAccessKey();
          restartTunnel();
        }
        res.writeHead(303, { location: "/remote/config", "cache-control": "no-store" });
        res.end();
        return;
      }
      if (path === "/remote/healthz") {
        text(res, 200, JSON.stringify({ ok: true, plugin: name, gui: guiAuthority(), ...status }));
        return;
      }

      // Everything else is the GUI: same runtime, same workspaces, same log.
      proxy.handleHttp(req, res);
    } catch (error) {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      text(res, 500, `dsh-remote: ${error.message}\n`);
    }
  });

  server.on("connection", (socket) => {
    socket.on("error", () => {});
  });
  server.on("clientError", (error, socket) => {
    if (error.code !== "ECONNRESET") log(`client error: ${error.message}`);
    socket.destroy();
  });
  server.on("upgrade", (req, socket, head) => {
    try {
      if (authorize(req, readStore().accessKey).ok === false) {
        socket.end("HTTP/1.1 401 Unauthorized\r\nconnection: close\r\n\r\n");
        return;
      }
      proxy.handleUpgrade(req, socket, head);
    } catch (error) {
      log(`upgrade failed: ${error.message}`);
      socket.destroy();
    }
  });

  const store0 = readStore();
  server.listen(store0.port, store0.host, () => {
    status.gateway = "listening";
    status.error = undefined;
    log(`listening on ${store0.host}:${store0.port} → ${guiAuthority()}`);
    for (const iface of lanAddresses()) {
      log(`  phone: http://${iface.address}:${store0.port}/?k=${readStore().accessKey} (${iface.name})`);
    }
    restartTunnel();
    // The listener is bound, so the link can now hand relayed requests to it.
    restartLink();
    // Publish what the edge should cache for the shell. Done here, not on the
    // request path, so it costs one request per start rather than one per asset.
    void publishShell();

    // Opt-in upkeep: a project added since the last run shows up without the
    // user remembering to press the button. A failure here is logged and
    // dropped — the page reports the same gap on its own.
    if (readStore().autoSyncProjects === true) {
      const timer = setTimeout(() => {
        syncProjects()
          .then((result) => {
            if (result.added.length > 0) log(`auto-synced projects: ${result.added.join(", ")}`);
          })
          .catch((error) => log(`auto-sync failed: ${error.message}`));
      }, 5000);
      timer.unref?.();
    }
  });
  server.on("error", (error) => {
    status.gateway = "failed";
    status.error = `端口 ${store0.port} 无法监听：${error.message}`;
    log(`listener failed: ${error.message}`);
  });

  ctx.effect(() => () => {
    link?.stop();
    tunnel?.stop();
    publicTunnel?.stop();
    server.close();
  }, "dsh-remote: listener");

  // ── the outbound link ─────────────────────────────────────────────────────

  /**
   * Dial out to the Worker and keep the link up.
   *
   * This replaces the tunnel entirely. Nothing here accepts an inbound
   * connection: the Worker relays phone requests down this socket, and the
   * requests are handed to our own listener on loopback — the same path a LAN
   * browser takes, so there is one proxy implementation rather than two.
   *
   * The heartbeat is 30 s and carries the interaction signals back, so the
   * gateway never has to poll for anything separately. The Worker treats five
   * minutes of silence as offline.
   */
  /**
   * Push the shell version the edge should serve from cache.
   *
   * The shell is immutable for a given version, so the edge can hand it out
   * indefinitely and no asset request has to wake the relay. Rotating the
   * version — on start-up, after a reconnect, and at shutdown — is the only
   * thing that needs to reach the edge.
   *
   * The version is derived from the asset URLs dsh serves, so an upgrade of
   * dsh itself also rotates it; a stale HTML referencing deleted bundles would
   * otherwise be served forever.
   */
  /**
   * A stamp for this plugin's own client half.
   *
   * The edge caches the shell — including the HTML this plugin injects — under
   * a version derived from dsh's own asset names. A plugin update changes none
   * of those names, so a phone would keep the cached shell indefinitely and the
   * new settings page would never reach it. Feeding our own client files into
   * the same version rotates that cache exactly when a dsh upgrade would.
   */
  function ownClientStamp() {
    const hash = createHash("sha256");
    for (const file of ["client.js", "public/remote-mobile.js", "public/remote-mobile.css"]) {
      try {
        hash.update(readFileSync(new URL(`./${file}`, import.meta.url)));
      } catch {
        // A missing file must not stop the shell from being published.
        hash.update(file);
      }
    }
    return hash.digest("hex").slice(0, 12);
  }

  async function publishShell() {
    const store = readStore();
    if (store.worker.url === "" || store.worker.registerSecret === "") return;
    const version = await computeShellVersion(store.port, ownClientStamp());
    if (version === "") return;
    const result = await publishShellVersion({
      workerUrl: store.worker.url,
      registerSecret: store.worker.registerSecret,
      version,
    });
    status.shell = result.ok ? `已推送 ${version}` : `推送失败：${result.detail}`;
    log(`shell version ${version}${result.ok ? " pushed" : ` failed: ${result.detail}`}`);
  }

  /** The GUI's pairing state machine. */
  function notePairRequired(reason, force = false) {
    // Idempotent on purpose: the edge repeats the instruction on every beat,
    // and keeping `at` stable is what stops a dismissed dialog reappearing.
    if (pairState.note(reason, force)) log(`edge asks for pairing (${reason})`);
  }

  function clearPairRequired() {
    if (pairState.clear()) log("edge reports a usable access key again");
  }

  /**
   * Pull the next redial forward, because someone is waiting for it.
   *
   * Both supervisors back off — five seconds, ten, twenty … capped at five
   * minutes — so a link that has been unreachable for an hour costs one dial
   * every five minutes instead of 720. That is right for a machine nobody is
   * standing at, and wrong for one where a person has just opened the settings
   * page, tapped the status ball on a phone, or shown up on the LAN listener:
   * they are asking "is it back?" and an invisible five-minute timer is not an
   * answer. The supervisors rate-limit their own nudges, so a page that polls
   * while open cannot turn this back into the five-second schedule the backoff
   * replaced.
   *
   * @param {string} source - where the interest came from, for the log.
   */
  function wakeLink(source) {
    if (link?.nudge() === true) log(`link retry pulled forward (${source})`);
    if (tunnel?.nudge() === true) log(`ssh tunnel retry pulled forward (${source})`);
    if (publicTunnel?.nudge() === true) log(`public tunnel retry pulled forward (${source})`);
  }

  function restartLink() {
    link?.stop();
    link = undefined;

    const store = readStore();
    status.workerUrl = store.worker.url === "" ? undefined : store.worker.url;

    if (store.worker.url === "" || store.worker.registerSecret === "") {
      status.worker = "未配置";
      status.link = "关闭";
      status.linkDetail = undefined;
      // No Worker means no edge to pair with, so any outstanding prompt is
      // about a deployment that no longer applies.
      pairState.clear();
      status.paired = false;
      status.daysLeft = 0;
      return;
    }

    status.worker = store.worker.url;
    status.link = "拨号中";
    status.linkDetail = undefined;

    link = startLink({
      workerUrl: store.worker.url,
      registerSecret: store.worker.registerSecret,
      accessKey: store.accessKey,
      localPort: () => readStore().port,
      heartbeatMs: 30_000,
      onStatus: (event) => {
        if (event.kind === "up") {
          status.link = "已连接";
          status.linkDetail = undefined;
          // The greeting states whether the edge still holds a usable key, so
          // this is the edge's answer rather than a local guess. An edge that
          // says nothing is not the same as one that says "no key".
          if (typeof event.paired === "boolean") {
            status.paired = event.paired;
            status.daysLeft = event.daysLeft ?? 0;
            if (event.paired === true) {
              clearPairRequired();
            } else {
              // A connection that comes up against an edge with no usable key is
              // the prompt's cue, and `force` makes it a new instruction even
              // when the reason has not changed: this is the remote reporting on
              // the link it just accepted, which is exactly what the dialog
              // exists to answer. The two-per-ten-minutes cap is what stops a
              // flapping link from turning that into a blinking window.
              const signal = (Array.isArray(event.signals) ? event.signals : [])
                .find((item) => item !== null && typeof item === "object" && item.kind === PAIR_SIGNAL);
              notePairRequired(signal?.reason === "expired" ? "expired" : "missing", true);
            }
          }
          // Re-assert the shell version after a reconnect: the edge may have
          // moved, or the previous push may have landed while we were down.
          void publishShell();
        } else if (event.kind === "dialing") {
          status.link = "拨号中";
        } else if (event.kind === "retrying" || event.kind === "dropped") {
          status.link = "断开，重试中";
          // The reason alone ("link closed") says nothing about whether waiting
          // is worth it. The supervisor's own next attempt is the honest answer,
          // and it grows: 5 秒, 10 秒, … 5 分钟.
          const wait = delayText(event.retryInMs);
          status.linkDetail = wait === undefined ? event.detail : `${event.detail} · ${wait}后重试`;
        }
      },
      onSignal: (signal) => {
        // The only instruction the edge issues: its key is gone, so this
        // machine must pair again. Everything here is idempotent — the edge
        // repeats it on every beat until it is satisfied.
        if (signal.kind !== PAIR_SIGNAL) {
          log(`link signal: ${JSON.stringify(signal)}`);
          return;
        }
        notePairRequired(signal.reason === "expired" ? "expired" : "missing");
      },
      onBeat: (beat) => {
        // Every beat carries the edge's own key status, and a beat with no
        // instruction is how it says "all good". That is also the only way this
        // side learns that a pairing done elsewhere — another machine, a curl
        // call, a rebuilt edge — has succeeded.
        if (typeof beat.paired !== "boolean") return;
        status.paired = beat.paired;
        status.daysLeft = beat.daysLeft ?? 0;
        if (beat.paired === true) {
          clearPairRequired();
          return;
        }
        // The status says the key is dead but the instruction is missing: an
        // older edge, which reports the state but never learned to signal it.
        // Same answer as a new one gives — and, because a repeated reason is
        // not a new instruction, this costs nothing on the beats that follow.
        const signalled = (Array.isArray(beat.signals) ? beat.signals : [])
          .some((item) => item !== null && typeof item === "object" && item.kind === PAIR_SIGNAL);
        if (!signalled) notePairRequired("missing");
      },
      log,
    });
  }

  function restartTunnel() {
    const generation = ++tunnelGeneration;
    tunnel?.stop();
    publicTunnel?.stop();
    tunnel = undefined;
    publicTunnel = undefined;
    status.publicUrl = undefined;

    const relay = readStore().relay;

    if (relay.mode === "cloudflare") {
      status.tunnel = "启动中";
      ensureCloudflared((message) => log(message))
        .then((binary) => {
          if (generation !== tunnelGeneration) return;
          publicTunnel = startQuickTunnel({
            localPort: readStore().port,
            binary,
            onUrl: (url) => {
              if (generation !== tunnelGeneration) return;
              status.tunnel = "up";
              status.error = undefined;
              status.publicUrl = url;
              log(`public: ${url}/?k=${readStore().accessKey}`);
              // The Worker is the address a phone actually opens now, so the
              // edge has to learn the new hostname before it is advertised.
              publishOrigin(url, generation);
            },
            onStatus: (event) => {
              if (generation !== tunnelGeneration) return;
              if (event.kind === "dialing") status.tunnel = "拨号中";
              if (event.kind === "dropped" || event.kind === "error") {
                status.tunnel = "断开，重试中";
                status.publicUrl = undefined;
              }
            },
          });
        })
        .catch((error) => {
          status.tunnel = "失败";
          status.error = `Cloudflare 隧道不可用：${error.message}`;
          log(`cloudflare unavailable: ${error.message}`);
        });
      return;
    }

    if (relay.mode === "ssh" && relay.host !== "") {
      const target = relay.user === "" ? relay.host : `${relay.user}@${relay.host}`;
      status.tunnel = "启动中";
      ensureKeyLogin({ target, sshPort: relay.sshPort, password: relay.password })
        .then((result) => {
          if (generation !== tunnelGeneration) return;
          if (!result.ok) {
            status.tunnel = "失败";
            status.error = `SSH 登录失败：${result.detail}`;
            log(`ssh provisioning failed: ${result.detail}`);
            return;
          }
          // The key works now; the password is no longer needed on disk.
          if (relay.password !== "") writeStore({ relay: { password: "" } });
          tunnel = startTunnel({
            target,
            remotePort: relay.remotePort,
            localPort: readStore().port,
            onStatus: (event) => {
              // Ignore callbacks from a tunnel this generation already replaced.
              if (generation !== tunnelGeneration) return;
              if (event.kind === "dialing") status.tunnel = "拨号中";
              if (event.kind === "established") {
                status.tunnel = "up";
                status.error = undefined;
                status.publicUrl = `http://${relay.host}:${relay.remotePort}`;
                log(`anywhere: ${status.publicUrl}/?k=${readStore().accessKey}`);
              }
              if (event.kind === "dropped") {
                // The forward is gone, so the published address is no longer
                // true — do not keep showing a URL that no longer answers.
                status.tunnel = "断开，重试中";
                status.publicUrl = undefined;
              }
              if (event.kind === "forward-refused") {
                status.tunnel = "端口被拒";
                status.publicUrl = undefined;
                status.error = `服务器拒绝转发 ${relay.remotePort}：（需要 GatewayPorts clientspecified，且安全组要放行该端口）`;
              }
            },
          });
        })
        .catch((error) => {
          status.tunnel = "失败";
          status.error = `SSH 隧道失败：${error.message}`;
        });
      return;
    }

    status.tunnel = "关闭";
    status.error = undefined;
  }

  log("mounted; settings at /remote/config");
}
