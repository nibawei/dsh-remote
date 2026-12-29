/*
 * Touch-drag check for the status ball, in a real browser.
 *
 * The unit suite can prove the cascade picks `touch-action: none` for the ball
 * (that is `the ball is draggable by touch` in test/run.mjs), but it cannot prove
 * the gesture actually survives. That is what this does: it serves the shipped
 * `public/remote-mobile.css` + `public/remote-mobile.js` unmodified, drives a
 * genuine finger drag through the Chrome DevTools Protocol, and asserts the ball
 * followed the finger, published no `pointercancel`, and remembered the new spot.
 *
 * It is not part of `npm test` because it needs a local Chrome and a free
 * loopback port. Run it when touching the ball's input handling:
 *
 *   node test/touch-drag.mjs
 *
 * The ball only mounts when the page is not loopback, and a CI box may have no
 * other interface, so Chrome is told to resolve a fake name to 127.0.0.1.
 */
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = new URL("..", import.meta.url);
const read = (path) => readFileSync(new URL(path, ROOT), "utf8");

const HOST_NAME = "dsh-remote.test";
const APP_PORT = 8797;
const DEBUG_PORT = 9225;
/** Worst case: a phone in portrait, which is where the ball is used. */
const VIEWPORT = { width: 390, height: 844, deviceScaleFactor: 2 };

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
].filter((entry) => typeof entry === "string" && entry !== "");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let passed = 0;
let failed = 0;
const check = (name, condition, detail) => {
  if (condition) {
    passed += 1;
    console.log(`  ok   ${name}`);
  } else {
    failed += 1;
    console.log(`  FAIL ${name}${detail === undefined ? "" : ` — ${detail}`}`);
  }
};

/** The page the ball is tested on: tall enough to pan, and nothing else. */
const PAGE = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<link rel="stylesheet" href="/remote-mobile.css">
<style>html,body{margin:0;font:15px/1.5 sans-serif}#tall{height:2400px}</style>
<script>
/* Every gesture event, so a cancelled pointer stream is visible. */
window.__ev = [];
["pointerdown","pointermove","pointerup","pointercancel","touchstart","touchmove","touchend","click"]
  .forEach(function (type) {
    document.addEventListener(type, function (event) {
      window.__ev.push(type + (event.pointerType ? ":" + event.pointerType : ""));
    }, true);
  });
</script>
</head><body><div id="tall"></div><script src="/remote-mobile.js"></script></body></html>`;

const server = createServer((request, response) => {
  const url = new URL(request.url ?? "/", `http://${HOST_NAME}`);
  if (url.pathname === "/remote-mobile.css") {
    response.writeHead(200, { "content-type": "text/css; charset=utf-8" });
    response.end(read("public/remote-mobile.css"));
    return;
  }
  if (url.pathname === "/remote-mobile.js") {
    response.writeHead(200, { "content-type": "text/javascript; charset=utf-8" });
    response.end(read("public/remote-mobile.js"));
    return;
  }
  if (url.pathname === "/remote/api/status") {
    response.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
    response.end(JSON.stringify({
      ok: true,
      mode: "lan",
      entry: `${HOST_NAME}:${APP_PORT}`,
      online: true,
      link: "已连接",
      paired: true,
      daysLeft: 173,
      auth: { via: "cookie", days: 7 },
    }));
    return;
  }
  response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  response.end(PAGE);
});

/** A CDP client over the browser websocket, flattened sessions only. */
class Cdp {
  #socket;
  #next = 1;
  #pending = new Map();

  constructor(socket) {
    this.#socket = socket;
    socket.addEventListener("message", (event) => {
      const message = JSON.parse(event.data);
      if (message.id === undefined) return;
      const entry = this.#pending.get(message.id);
      if (entry === undefined) return;
      this.#pending.delete(message.id);
      if (message.error !== undefined) entry.reject(new Error(message.error.message));
      else entry.resolve(message.result);
    });
  }

  send(method, params = {}, sessionId) {
    const id = this.#next++;
    const payload = { id, method, params };
    if (sessionId !== undefined) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      this.#socket.send(JSON.stringify(payload));
    });
  }
}

async function browserSocket() {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    try {
      const body = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/version`)).json();
      if (body.webSocketDebuggerUrl !== undefined) return body.webSocketDebuggerUrl;
    } catch {
      // Chrome is still starting.
    }
    await sleep(250);
  }
  throw new Error("chrome never answered on the devtools port");
}

const chromePath = CHROME_CANDIDATES.find((candidate) => {
  try {
    readFileSync(candidate);
    return true;
  } catch {
    return false;
  }
});
if (chromePath === undefined) {
  console.error("no Chrome found; set CHROME_PATH to a Chrome/Chromium binary");
  process.exit(2);
}

await new Promise((resolve) => server.listen(APP_PORT, "127.0.0.1", resolve));
const shots = join(tmpdir(), "dsh-remote-touch-drag");
mkdirSync(shots, { recursive: true });

const chrome = spawn(chromePath, [
  "--headless=new",
  `--remote-debugging-port=${DEBUG_PORT}`,
  `--user-data-dir=${join(shots, "profile")}`,
  `--host-resolver-rules=MAP ${HOST_NAME} 127.0.0.1`,
  "--no-first-run",
  "--no-default-browser-check",
  "--disable-extensions",
  "--disable-breakpad",
  "--disable-crash-reporter",
  "--hide-scrollbars",
  "about:blank",
], { stdio: "ignore" });

try {
  const ws = new WebSocket(await browserSocket());
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", reject, { once: true });
  });
  const cdp = new Cdp(ws);
  const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
  await cdp.send("Page.enable", {}, sessionId);
  await cdp.send("Runtime.enable", {}, sessionId);
  await cdp.send("Emulation.setDeviceMetricsOverride", { ...VIEWPORT, mobile: true }, sessionId);
  await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }, sessionId);

  const evaluate = async (expression) => {
    const result = await cdp.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, sessionId);
    if (result.exceptionDetails !== undefined) throw new Error(result.exceptionDetails.text);
    return result.result.value;
  };

  await cdp.send("Page.navigate", { url: `http://${HOST_NAME}:${APP_PORT}/` }, sessionId);
  await sleep(1200);

  const before = await evaluate(`(() => {
    const ball = document.getElementById("dshr-ball");
    if (ball === null) return { missing: true, hostname: location.hostname };
    const rect = ball.getBoundingClientRect();
    return {
      hostname: location.hostname,
      left: Math.round(rect.left), top: Math.round(rect.top),
      cx: rect.left + rect.width / 2, cy: rect.top + rect.height / 2,
      touchAction: getComputedStyle(ball).touchAction,
      userSelect: getComputedStyle(ball).userSelect
    };
  })()`);
  check("the ball mounts off loopback", before.missing !== true, `hostname ${before.hostname}`);
  check("it is styled to swallow the gesture itself", before.touchAction === "none",
    `computed touch-action: ${before.touchAction}`);
  check("and its text is not selectable mid-drag", before.userSelect === "none",
    `computed user-select: ${before.userSelect}`);

  // A finger drag: press on the ball, move up-left, release.
  const startX = before.cx;
  const startY = before.cy;
  await cdp.send("Input.dispatchTouchEvent",
    { type: "touchStart", touchPoints: [{ x: startX, y: startY, id: 1 }] }, sessionId);
  for (let step = 1; step <= 8; step += 1) {
    await sleep(24);
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [{ x: startX - step * 22, y: startY - step * 10, id: 1 }],
    }, sessionId);
  }
  await sleep(40);
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }, sessionId);
  await sleep(300);

  const after = await evaluate(`(() => {
    const ball = document.getElementById("dshr-ball");
    const rect = ball.getBoundingClientRect();
    return {
      left: Math.round(rect.left), top: Math.round(rect.top),
      dragging: ball.dataset.dragging ?? null,
      stored: (() => { try { return localStorage.getItem("dshr-ball-position"); } catch (error) { return null; } })(),
      events: (window.__ev || []).filter((entry) => entry.startsWith("pointer")),
      scrollY: Math.round(window.scrollY)
    };
  })()`);

  const dx = after.left - before.left;
  const dy = after.top - before.top;
  check("the pointer stream is not cancelled mid-drag",
    !after.events.some((entry) => entry.startsWith("pointercancel")), after.events.join(","));
  check("the ball followed the finger", dx < -100 && dy < -40, `moved dx=${dx} dy=${dy}`);
  check("the page did not pan instead", after.scrollY === 0, `scrollY=${after.scrollY}`);
  check("the dragging flag is cleared on release", after.dragging === null, String(after.dragging));
  check("the new position is remembered", typeof after.stored === "string" && after.stored.includes("\"x\""),
    String(after.stored));
} catch (error) {
  console.error(error);
  failed += 1;
} finally {
  chrome.kill();
  server.close();
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
