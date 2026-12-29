/**
 * dsh-remote edge: the public address a phone opens, and the object the
 * gateway dials into.
 *
 * There is no inbound tunnel. Nothing on the home machine is listening to the
 * internet; the gateway opens one outbound WebSocket to this Worker instead,
 * and phones reach the same Worker. Those two sides never talk to each other
 * directly — `GatewayLink` is the only path between them.
 *
 * Two gates, and they fail differently:
 *
 *   this Worker   one account and a SHA-512 password digest, exchanged for a
 *                 signed cookie. Stops anyone who has the address but not the
 *                 credentials, and is the only gate that can show a form.
 *   the gateway   its own access key, still enforced on every relayed request.
 *                 A stranger who somehow reached the relayed stream still has
 *                 to present it.
 *
 * Nothing here reads or writes storage on the request path: the session is a
 * signed cookie, and "is the machine online?" is answered by whether the relay
 * object currently holds a socket.
 */

import type { Env } from "./types";
import { bearer, clientIp, timingSafeEqual, verifyCredentials } from "./auth";
import { clearCookie, COOKIE_NAME, mintSession, parseCookies, sessionCookie, sessionFromRequest } from "./session";
import { renderLogin } from "./login";
import { renderStatus, statusPayload } from "./status";
import type { StatusInput } from "./status";

export { GatewayLink } from "./link";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

function html(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store, no-transform",
      "referrer-policy": "no-referrer",
      "x-frame-options": "DENY",
    },
  });
}

/**
 * Constrain a post-login destination to this site.
 *
 * `next` arrives in a form field, so without this an attacker could hand out
 * `?next=https://evil.example` and use the real login page as a credible
 * springboard. Only an absolute *path* is accepted; `//host` is
 * protocol-relative and is rejected with the rest.
 */
function safeNext(value: string | null | undefined): string {
  if (typeof value !== "string" || value === "") return "/";
  if (!value.startsWith("/")) return "/";
  if (value.startsWith("//")) return "/";
  return value;
}

function loginPage(input: { error?: string; next?: string; account?: string; status?: number }): Response {
  return html(renderLogin(input), input.status ?? 200);
}

/**
 * Whether this caller wants the machine-readable status rather than the page.
 *
 * `?format=json` is explicit; the `accept` check is what lets `fetch()` with
 * `accept: application/json` (what the page itself polls) get JSON without
 * having to know the query parameter. A browser navigation sends `text/html`,
 * so it keeps getting the page.
 */
function wantsJson(request: Request, url: URL): boolean {
  if (url.searchParams.get("format") === "json") return true;
  const accept = request.headers.get("accept") ?? "";
  return accept.includes("application/json") && !accept.includes("text/html");
}

/** The single relay object. One gateway per deployment. */
function linkStub(env: Env): DurableObjectStub {
  return env.LINK.get(env.LINK.idFromName("gateway"));
}

/** The internal paths the relay object answers directly. */
const LINK_INTERNAL = new Set(["/__status", "/__throttle", "/__unpair"]);

async function handleLogin(request: Request, env: Env): Promise<Response> {
  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return loginPage({ error: "表单格式不对，请重试。", status: 400 });
  }
  const account = String(form.get("account") ?? "");
  const password = String(form.get("password") ?? "");
  const next = safeNext(String(form.get("next") ?? "/"));

  const link = linkStub(env);
  const gate = await link.fetch("https://link.invalid/__throttle", {
    method: "POST",
    body: JSON.stringify({ ip: clientIp(request) }),
  });
  const verdict = (await gate.json()) as { allowed: boolean; retryAfter?: number };
  if (!verdict.allowed) {
    return loginPage({
      error: `尝试次数过多，请 ${Math.ceil((verdict.retryAfter ?? 300) / 60)} 分钟后再试。`,
      next,
      account,
      status: 429,
    });
  }

  if (!(await verifyCredentials(env, account, password))) {
    // Recorded inside the relay object, which keeps the counter in memory and
    // out of the storage budget.
    await link.fetch("https://link.invalid/__throttle", {
      method: "POST",
      body: JSON.stringify({ ip: clientIp(request), fail: true }),
    });
    return loginPage({ error: "用户名或密码不对。", next, account, status: 401 });
  }

  const cookie = await mintSession(env, account);
  return new Response(null, {
    status: 303,
    headers: { location: next, "set-cookie": sessionCookie(cookie), "cache-control": "no-store" },
  });
}

// ── the shell cache ─────────────────────────────────────────────────────────

/**
 * Cache keys live on a synthetic origin so they can never collide with a real
 * request, and so the version can be part of the key.
 *
 * Storing the version in the Cache API rather than KV or the relay object is
 * the whole trick: reading it costs no KV operation and, critically, does not
 * wake the Durable Object — the object is the thing being conserved.
 */
const SHELL_KEY_PREFIX = "https://shell.dsh-remote.invalid";
const VERSION_KEY = `${SHELL_KEY_PREFIX}/__version`;

/** The version the gateway last reported, or `0` before the first push. */
async function readShellVersion(): Promise<string> {
  const hit = await caches.default.match(VERSION_KEY);
  if (hit === undefined) return "0";
  const value = (await hit.text()).trim();
  return value === "" ? "0" : value;
}

/**
 * Whether the gateway said "do not keep this".
 *
 * `no-store` is what this plugin's own `json()`/`text()` helpers send for every
 * dynamic answer, and `no-cache` is the weaker form a reverse proxy in front of
 * dsh may use. Either one means the body is a reading of the current state, so
 * the one-year immutable treatment below would turn it into a lie.
 */
function isUncacheable(response: Response): boolean {
  const directive = (response.headers.get("cache-control") ?? "").toLowerCase();
  return directive.includes("no-store") || directive.includes("no-cache");
}

/**
 * Serve one shell request from the edge cache, filling it on a miss.
 *
 * A cache key that includes the version means an update needs no purging: the
 * old entries simply stop being addressed and age out on their own.
 */
async function serveShell(request: Request, env: Env): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return linkStub(env).fetch(request);
  }

  const url = new URL(request.url);
  const version = await readShellVersion();
  const key = new Request(`${SHELL_KEY_PREFIX}${url.pathname}${url.search}&v=${version}`);

  const hit = await caches.default.match(key);
  if (hit !== undefined) return hit;

  const response = await linkStub(env).fetch(request);
  // Only a complete document or asset is worth keeping. A 401, a 503 or a
  // partial error must reach the browser untouched.
  if (response.status !== 200) return response;
  // An answer the gateway marked uncacheable is a live reading, not shell: the
  // status ball's `/remote/api/status` and `/remote/healthz` are the two that
  // exist today. Storing one of those as `immutable` would freeze "is the link
  // up" for the lifetime of this shell version — the worst possible answer to
  // that question.
  if (isUncacheable(response)) return response;

  const cacheable = new Response(response.body, response);
  cacheable.headers.set("cache-control", "public, max-age=31536000, immutable");
  cacheable.headers.delete("set-cookie");
  await caches.default.put(key, cacheable.clone());
  return cacheable;
}

/**
 * The re-authorisation page.
 *
 * Shown after the password login when no access key is held, and again when one
 * has passed its 180-day life. It is the only place a pairing code is rendered,
 * which is why the code lives behind the password rather than on a public page.
 */
function pairingPage(code: string, createdAt: number): string {
  const minutes = Math.max(0, 10 - Math.floor((Date.now() - createdAt) / 60_000));
  const digits = code.split("").map((digit) => `<span>${digit}</span>`).join("");
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>配对 · dsh</title>
<style>
  body { margin:0; min-height:100vh; display:flex; align-items:center; justify-content:center;
    padding:24px; background:#0f1115; color:#e7ebf3;
    font:15px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif; }
  .card { max-width:360px; width:100%; background:#161a21; border:1px solid #252b36;
    border-radius:16px; padding:24px 22px; }
  h1 { font-size:18px; margin:0 0 6px; }
  p { color:#8b95a7; font-size:13px; margin:0 0 16px; }
  .code { display:flex; gap:8px; justify-content:center; margin:18px 0 8px; }
  .code span { width:40px; height:52px; display:flex; align-items:center; justify-content:center;
    background:#0f1115; border:1px solid #3a4455; border-radius:10px;
    font:600 24px/1 ui-monospace, Menlo, monospace; letter-spacing:0; }
  .hint { text-align:center; color:#8b95a7; font-size:12px; }
  ol { padding-left:18px; margin:16px 0 0; color:#8b95a7; font-size:12.5px; }
  li { margin:5px 0; }
  code { background:#0f1115; border:1px solid #252b36; border-radius:5px; padding:1px 5px;
    font-family:ui-monospace, Menlo, monospace; font-size:12px; }
</style></head>
<body><div class="card">
  <h1>需要配对</h1>
  <p>远端还没有可用的访问密钥。把这 6 位数填进电脑上 dsh 的「设置 → 远程访问」。</p>
  <div class="code">${digits}</div>
  <div class="hint">约 ${minutes} 分钟后失效，只能使用一次</div>
  <ol>
    <li>在电脑上打开 dsh</li>
    <li>进入 <code>设置 → 远程访问</code></li>
    <li>填入上面的 6 位数，点「配对」</li>
  </ol>
  <p class="hint" style="margin-top:14px">这一页会自动检测，配对成功后立刻打开。</p>
</div>
<script>
/*
 * Watch for the pairing landing, so nobody has to know to refresh.
 *
 * Two seconds is the compromise: fast enough to feel immediate after typing six
 * digits on the other machine, slow enough that a page left open on a desk is
 * not a continuous stream of relay wakes.
 */
(function () {
  var timer = setInterval(function () {
    fetch("/__pair-state", { credentials: "same-origin" })
      .then(function (response) { return response.ok ? response.json() : null; })
      .then(function (state) {
        if (state && state.paired === true) {
          clearInterval(timer);
          location.replace("/");
        }
      })
      .catch(function () { /* keep waiting */ });
  }, 2000);
})();
</script>
</body></html>`;
}

/**
 * Shown when the gateway is paired but not currently connected.
 *
 * It re-checks itself every ten seconds. The interval is a compromise: shorter
 * means a faster recovery when the machine comes back, longer means fewer relay
 * calls while it is away. Ten seconds is one relay wake per check, and the page
 * only exists while something is actually wrong.
 */
function waitingPage(): string {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="refresh" content="10">
<meta name="robots" content="noindex, nofollow">
<title>等待连接 · dsh</title>
<style>
  body { margin:0; min-height:100vh; display:flex; align-items:center; justify-content:center;
    padding:24px; background:#0f1115; color:#e7ebf3;
    font:15px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif; }
  .card { max-width:340px; width:100%; background:#161a21; border:1px solid #252b36;
    border-radius:16px; padding:26px 22px; text-align:center; }
  h1 { font-size:18px; margin:0 0 8px; }
  p { color:#8b95a7; font-size:13px; margin:0; }
  .dot { width:8px; height:8px; border-radius:50%; background:#e2b24a; display:inline-block;
    margin-right:7px; animation:pulse 1.4s ease-in-out infinite; }
  @keyframes pulse { 0%,100% { opacity:.35 } 50% { opacity:1 } }
  .spin { margin:0 auto 16px; width:34px; height:34px; border-radius:50%;
    border:2px solid #252b36; border-top-color:#3f63f5; animation:turn 0.9s linear infinite; }
  @keyframes turn { to { transform:rotate(360deg) } }
</style></head>
<body><div class="card">
  <div class="spin"></div>
  <h1><span class="dot"></span>等待网关上线</h1>
  <p>这一页会在 10 秒后自动重试。如果一直停在这里，说明电脑上的 dsh 没有运行，
     或者它连不上远端——打开 dsh 的「设置 → 远程访问」看链路状态。</p>
</div></body></html>`;
}

/** Fetch a live pairing code from the relay object. */
async function currentPairingCode(env: Env): Promise<{ code: string; createdAt: number }> {
  const response = await linkStub(env).fetch("https://link.invalid/__pair-code", { method: "POST" });
  return (await response.json()) as { code: string; createdAt: number };
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === "/__health") return json({ ok: true, service: "dsh-remote-worker" });

    // The gateway dialling in. Authenticated before the upgrade is accepted:
    // an unauthenticated socket must never be able to claim the gateway slot
    // and start receiving relayed traffic.
    if (path === "/__link") {
      const presented = url.searchParams.get("k") ?? "";
      const expected = env.REGISTER_SECRET ?? "";
      if (expected === "" || !timingSafeEqual(presented, expected)) {
        return json({ error: "unauthorized" }, 401);
      }
      return linkStub(env).fetch(request);
    }

    if (LINK_INTERNAL.has(path)) {
      if (!timingSafeEqual(bearer(request), env.REGISTER_SECRET ?? "")) {
        return json({ error: "unauthorized" }, 401);
      }
      return linkStub(env).fetch(request);
    }

    // The gateway reports a shell version when it starts, when it stops, and
    // whenever dsh's own asset hashes change. This is the only write the shell
    // cache takes, and it is a cache put — no KV operation, no relay wake.
    if (path === "/__shell") {
      if (!timingSafeEqual(bearer(request), env.REGISTER_SECRET ?? "")) {
        return json({ error: "unauthorized" }, 401);
      }
      if (request.method !== "POST") return json({ error: "method not allowed" }, 405);
      let body: { version?: unknown };
      try {
        body = (await request.json()) as { version?: unknown };
      } catch {
        return json({ error: "body must be JSON" }, 400);
      }
      const version = typeof body.version === "string" ? body.version.slice(0, 128) : "";
      if (version === "") return json({ error: "version required" }, 400);
      await caches.default.put(
        VERSION_KEY,
        new Response(version, { headers: { "content-type": "text/plain", "cache-control": "no-store" } }),
      );
      return json({ ok: true, version });
    }

    if (path === "/__login") {
      if (request.method === "POST") return handleLogin(request, env);
      const existing = await sessionFromRequest(request, env);
      const next = safeNext(url.searchParams.get("next") ?? "/");
      if (existing !== null) {
        return new Response(null, { status: 303, headers: { location: next } });
      }
      return loginPage({ next });
    }

    // Signing out has to be reachable from a phone with no dev tools, so GET
    // shows a one-button confirmation and only the POST actually clears the
    // cookie. A GET that mutates state would also be a CSRF target: any page
    // could sign the user out with an <img> tag.
    if (path === "/__logout") {
      if (request.method === "POST") {
        return new Response(null, {
          status: 303,
          // Land on the form, not on `/`: `/` would immediately 401 back to the
          // form anyway, and the extra hop looks like a failure.
          headers: { location: "/__login", "set-cookie": clearCookie(), "cache-control": "no-store" },
        });
      }
      return html(
        `<!doctype html><meta charset="utf-8">
         <meta name="viewport" content="width=device-width, initial-scale=1">
         <title>退出登录 · dsh</title>
         <body style="font:15px/1.6 -apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC',sans-serif;
                      min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;margin:0">
         <form method="post" action="/__logout" style="max-width:320px;width:100%">
           <h1 style="font-size:18px;margin:0 0 6px">退出登录</h1>
           <p style="margin:0 0 18px;color:#697386;font-size:13px">
             退出后这台设备需要重新输入用户名和密码。内网直连的那条路径不受影响。</p>
           <button type="submit" style="width:100%;height:44px;font:inherit;font-size:15px;font-weight:600;
                   color:#fff;background:#3f63f5;border:1px solid #3f63f5;border-radius:10px;cursor:pointer">
             退出登录</button>
         </form></body>`,
      );
    }

    const session = await sessionFromRequest(request, env);
    if (session === null) {
      // An expired session must not be mistaken for a broken app. The GUI's
      // RPC and fetch calls parse their responses; handing them the sign-in
      // HTML turns "please sign in again" into a JSON syntax error. Answer the
      // API in its own language so the client can react properly.
      if (path.startsWith("/api/") || request.headers.get("Upgrade") !== null) {
        return json({ error: "unauthorized", reason: "session-expired" }, 401);
      }

      // Everything else lands on the form, carrying the originally requested
      // path so a bookmarked deep link survives the detour.
      const page = loginPage({ next: safeNext(path + url.search), status: 401 });
      // Clear only a cookie that was actually presented. Wiping one on a request
      // that carried none is pointless, and some sub-resource fetches
      // legitimately arrive without a cookie — clearing there logs a valid user
      // out for no reason.
      if (parseCookies(request)[COOKIE_NAME] !== undefined) {
        page.headers.append("set-cookie", clearCookie());
      }
      return page;
    }

    // ── the status page ─────────────────────────────────────────────────────
    // Sits behind the password session with everything else, and deliberately
    // before the document probe below: the app cannot render without a live
    // link, so this page has to answer *while* the link is down. It reads the
    // relay object once (an in-memory answer, no storage) and never contacts
    // the gateway, so a dead machine still produces a truthful reading.
    if (path === "/status") {
      const probe = await linkStub(env).fetch("https://link.invalid/__status");
      const relay = (await probe.json()) as {
        online?: unknown;
        lastSeen?: unknown;
        paired?: unknown;
        keyExpiresAt?: unknown;
        daysLeft?: unknown;
      };
      // `request.cf` is the platform's geolocation object; it is absent in
      // local development, so both fields stay strings and may be empty.
      const cf = (request as unknown as { cf?: { colo?: string; country?: string } }).cf;
      const input: StatusInput = {
        online: relay.online === true,
        lastSeen: Number(relay.lastSeen ?? 0) || 0,
        paired: relay.paired === true,
        keyExpiresAt: Number(relay.keyExpiresAt ?? 0) || 0,
        daysLeft: Number(relay.daysLeft ?? 0) || 0,
        shellVersion: await readShellVersion(),
        account: env.ACCOUNT_NAME ?? "",
        entry: url.host,
        colo: cf?.colo ?? "",
        country: cf?.country ?? "",
        now: Date.now(),
      };
      if (wantsJson(request, url)) return json(statusPayload(input));
      return html(renderStatus(input));
    }

    // A pairing page the user can re-open on purpose.
    if (path === "/__pair") {
      const info = await currentPairingCode(env);
      return html(pairingPage(info.code, info.createdAt), 428);
    }

    // What the pairing page polls while it waits. Deliberately tiny: it answers
    // one boolean so the wait costs the relay as little as possible.
    if (path === "/__pair-state") {
      const probe = await linkStub(env).fetch("https://link.invalid/__status");
      const state = (await probe.json()) as { paired?: boolean; online?: boolean };
      return json({ paired: state.paired === true, online: state.online === true });
    }

    // ── shell vs data ───────────────────────────────────────────────────────
    // The shell — the HTML, its content-hashed bundles, the plugin's assets —
    // is immutable for a given version, so it is served from the edge cache and
    // never wakes the relay. Only RPC traffic (the API and its WebSocket) goes
    // through the object. That is what keeps Durable Object usage to the data
    // path alone: a page load used to wake it for every script and icon.
    if (path.startsWith("/api/") || request.headers.get("Upgrade") !== null) {
      return linkStub(env).fetch(request);
    }

    // Only render the app once the edge has actually heard from the gateway.
    //
    // A cached shell served while the machine is offline is the worst failure
    // mode there is: the page loads perfectly and then does nothing, which
    // reads as "the app is broken" rather than "the link is down". This costs
    // one relay call per document navigation — assets are unaffected and still
    // come straight from the edge cache.
    const wantsDocument = path === "/" ||
      (request.headers.get("accept") ?? "").includes("text/html");
    if (wantsDocument && !path.startsWith("/remote/")) {
      const probe = await linkStub(env).fetch("https://link.invalid/__status");
      const state = (await probe.json()) as { online?: boolean; paired?: boolean };
      if (state.paired !== true) {
        const info = await currentPairingCode(env);
        return html(pairingPage(info.code, info.createdAt), 428);
      }
      if (state.online !== true) return html(waitingPage(), 503);
    }

    const response = await serveShell(request, env);
    // 428 is the relay saying it holds no usable access key. Render the page
    // that fixes it instead of passing a bare JSON error to a browser.
    if (response.status === 428) {
      const info = await currentPairingCode(env);
      return html(pairingPage(info.code, info.createdAt), 428);
    }
    return response;
  },
} satisfies ExportedHandler<Env>;
