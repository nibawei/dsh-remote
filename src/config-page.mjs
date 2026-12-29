/**
 * The plugin's own settings page, served by the dsh web server on loopback.
 *
 * Deliberately server-rendered HTML with no client bundle: configuring the
 * relay is a rare, one-off action, and a plain form works identically in the
 * desktop GUI's browser tab and in a phone browser.
 */

const ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

function esc(value) {
  return String(value ?? "").replace(/[&<>"']/gu, (char) => ESCAPES[char]);
}

/**
 * Page-local rules only.
 *
 * Colours, radii and fonts come from `/remote-theme.css` — the same file the
 * Cloudflare login and pairing pages inline — so this page belongs to the same
 * product as the GUI it configures. The two local aliases below are the names
 * this stylesheet grew up with; they now point at the shared theme.
 */
const STYLE = `
:root {
  --panel: var(--bg-raised);
  --dim: var(--fg-dim);
}
body { padding:28px 20px 60px; }
.wrap { max-width:720px; margin:0 auto; }
h1 { font-size:22px; margin:0 0 4px; }
h2 { font-size:14px; text-transform:uppercase; letter-spacing:.08em; color:var(--dim); margin:28px 0 10px; }
.sub { color:var(--dim); font-size:13px; margin-bottom:22px; }
.card { background:var(--panel); border:1px solid var(--line); border-radius:var(--radius-lg); padding:16px 18px; margin-bottom:14px; }
.row { display:flex; gap:10px; align-items:baseline; flex-wrap:wrap; }
.k { color:var(--dim); font-size:12.5px; min-width:96px; }
.v { font-family:var(--mono); font-size:13px; word-break:break-all; }
label { display:block; font-size:13px; color:var(--dim); margin:14px 0 5px; }
input, select { width:100%; height:40px; padding:0 11px; border:1px solid var(--line); border-radius:var(--radius-sm);
  background:var(--bg); color:var(--fg); font:inherit; font-size:14px; }

/* Colours here are hard-coded and marked important on purpose. This page is
   also opened inside hosts that inject their own stylesheets, and a themed
   variable that resolved to the wrong value there produced a white-on-white
   button. dsh's own primary pair (near-black on light, white on dark) is
   legible in either theme and cannot be overridden from the outside. */
button { height:42px; padding:0 18px; border-radius:var(--radius-md); cursor:pointer;
  background:#0f1115 !important; color:#ffffff !important; border:1px solid #0f1115 !important;
  font:inherit; font-weight:600; }
@media (prefers-color-scheme: dark) {
  button { background:#f9fafb !important; color:#0f1115 !important; border:1px solid #f9fafb !important; }
}
button.ghost { background:transparent !important; color:var(--fg) !important; border:1px solid var(--line-strong) !important;
  font-weight:500; }
button:hover { filter:brightness(1.08); }
button:active { transform:translateY(1px); }
button:disabled { opacity:.6; cursor:default; }
form.inline { display:inline; }
.qr { display:block; width:132px; height:132px; margin:10px 0 4px; border-radius:var(--radius-sm); background:#ffffff; padding:6px; }
details { margin:0 0 14px; }
summary { cursor:pointer; padding:11px 14px; border:1px solid var(--line); border-radius:var(--radius-md); background:var(--panel);
  font-size:13.5px; color:var(--dim); list-style:none; }
summary::-webkit-details-marker { display:none; }
summary::before { content:"▸ "; }
details[open] summary::before { content:"▾ "; }
details[open] summary { margin-bottom:12px; }
.url { display:block; padding:10px 12px; border-radius:var(--radius-sm); background:var(--bg); border:1px solid var(--line);
  font-family:var(--mono); font-size:12.5px; margin:8px 0; word-break:break-all; }
.pill { display:inline-block; padding:2px 9px; border-radius:999px; font-size:12px; border:1px solid var(--line); color:var(--dim); }
.pill.on { color:var(--ok); border-color:var(--ok); }
.pill.off { color:var(--warn); border-color:var(--warn); }
.note { font-size:12.5px; color:var(--dim); margin-top:8px; }
ol { padding-left:20px; } li { margin:5px 0; font-size:13.5px; }
code { background:var(--bg-sunken); border:1px solid var(--line-soft); border-radius:var(--radius-xs); padding:1px 5px;
  font-family:var(--mono); font-size:12.5px; }
`;

/**
 * Render the settings page.
 *
 * @param {{
 *   store: object,
 *   status: {gateway?: string, tunnel?: string, publicUrl?: string, lanUrls?: string[], error?: string},
 * }} input
 */
export function renderConfigPage(input) {
  const { store, status } = input;
  const relay = store.relay ?? {};
  const mode = relay.mode ?? "off";
  const key = store.accessKey ?? "";
  const worker = store.worker ?? {};
  const workerUrl = worker.url ?? "";

  /** One QR image tag; the encoder lives on the host, not in this page. */
  const qr = (value) => `<img class="qr" src="/remote/api/qr?text=${encodeURIComponent(value)}" alt="扫码打开" loading="lazy">`;

  /*
   * The project list this page cannot fix by itself.
   *
   * The action lives in the dsh settings section, because registering a
   * workspace writes the user's own durable state — that is not something a
   * one-tap button on a public-facing page should reach for. This page tells
   * the user what is missing and where to press.
   */
  const projects = input.projects ?? { total: 0, registered: [], missing: [] };
  const missingProjects = projects.missing ?? [];
  const projectsBlock = missingProjects.length > 0
    ? `<div class="note">磁盘上有 ${projects.total} 个目录的历史记录，其中 ${missingProjects.length} 个没进 dsh 的工作区列表，打开侧边栏看不到它们：</div>` +
      missingProjects.map((item) => `<span class="url">${esc(item.title)} — ${item.sessions} 个会话</span>`).join("") +
      `<div class="note">在电脑上的 dsh 里打开 <b>设置 → 远程访问</b>，点「补齐」即可，那边的按钮会写进 dsh 自己的工作区列表。</div>`
    : `<div class="note">磁盘上有历史记录的 ${projects.total} 个目录，都在 dsh 的侧边栏里。手机上打开就是这个列表。</div>`;
  const lanBlock = (status.lanUrls ?? []).length === 0
    ? '<div class="note">没有检测到局域网地址。</div>'
    : (status.lanUrls ?? []).map((url, index) => `<span class="url">${esc(url)}/?k=${esc(key)}</span>${index === 0 ? qr(`${url}/?k=${key}`) : ""}`).join("");

  /*
   * Two public entries, and they are not interchangeable.
   *
   * The Worker is the address to hand out: it is stable and it asks for a
   * password. The tunnel hostname is neither — it is reassigned on every
   * reconnect and it authenticates with a query-string key — so it is shown
   * only as the fallback that reaches the gateway directly.
   */
  const workerBlock = workerUrl === ""
    ? ""
    : `<div class="note" style="margin-top:8px">公网登录入口（推荐，需要用户名和密码）</div>
       <span class="url">${esc(workerUrl)}</span>${qr(workerUrl)}`;

  const publicBlock = status.publicUrl === undefined
    ? '<div class="note">尚未建立公网入口。</div>'
    : `<div class="note" style="margin-top:8px">隧道地址（每次重连都会变，直接访问需要访问密钥）</div>
       <span class="url">${esc(status.publicUrl)}/?k=${esc(key)}</span>`;

  /*
   * Whether the edge will actually accept that key.
   *
   * This page cannot pair — the six digits are shown on the phone, and the
   * dialog that asks for them lives in the GUI — but it must not pretend
   * everything is fine when the edge has already rejected the key.
   */
  const pairing = status.pair ?? null;
  const pairLabel = pairing !== null
    ? (pairing.reason === "expired" ? "密钥已过期，要重新配对" : "远端还没有密钥")
    : status.paired === true
      ? `已配对${typeof status.daysLeft === "number" && status.daysLeft > 0 ? `，剩 ${status.daysLeft} 天` : ""}`
      : "未配对";
  const pairBlock = status.workerUrl === undefined || status.workerUrl === ""
    ? ""
    : `<div class="row"><span class="k">远端配对</span><span class="pill ${pairing === null && status.paired === true ? "on" : "off"}">${esc(pairLabel)}</span></div>` +
      (pairing === null
        ? ""
        : `<div class="note" style="color:var(--warn)">公网那一侧现在进不来。在手机上打开公网地址并登录，页面会显示一个 6 位配对码——在 dsh 的 <b>设置 → 远程访问</b> 里填，或者等那边自己弹出来的输入框。</div>`);

  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="light dark">
<title>dsh remote</title>
<link rel="stylesheet" href="/remote-theme.css">
<style>${STYLE}</style></head>
<body><div class="wrap">
<h1>dsh remote</h1>
<div class="sub">从任何地方访问这台机器的 dsh。手机访问 dsh 本身的界面——同一份工作区、同一份聊天记录。</div>

<h2>扫码打开</h2>
<div class="card">${lanBlock}${workerBlock}${publicBlock}
  <div class="note">用手机相机扫。同一 WiFi 时用带 <code>192.168.</code> 的那条，最快；不在同一网络时用 Worker 那条，登录一次就能进。第一次打开会把密钥换成 cookie，之后加进主屏就是一个全屏 app。</div>
</div>

<h2>当前状态</h2>
<div class="card">
  <div class="row"><span class="k">网关</span><span class="pill ${status.gateway === "listening" ? "on" : "off"}">${esc(status.gateway ?? "未启动")}</span><span class="k" style="margin-left:16px">隧道</span><span class="pill ${status.tunnel === "up" ? "on" : "off"}">${esc(status.tunnel ?? "未启动")}</span></div>
  ${status.error === undefined ? "" : `<div class="note" style="color:var(--warn)">${esc(status.error)}</div>`}
  <div class="row" style="margin-top:8px"><span class="k">访问密钥</span><span class="v">${esc(key)}</span></div>
  <div class="row"><span class="k">Worker 链路</span><span class="pill ${status.link === "已连接" ? "on" : "off"}">${esc(status.link ?? "未启动")}</span><span class="note">${esc(status.workerUrl ?? "未配置 Worker 地址")}</span></div>
  ${status.linkDetail === undefined ? "" : `<div class="note" style="color:var(--warn)">${esc(status.linkDetail)}</div>`}
  ${pairBlock}
  <form class="inline" method="post" action="/remote/rotate" style="margin-top:10px">
    <button class="ghost" type="submit">换一把密钥（所有已配对设备失效）</button>
  </form>
</div>

<h2>项目</h2>
<div class="card">${projectsBlock}
</div>

<h2>中继服务器</h2>
<details${mode === "off" ? "" : " open"}>
<summary>${mode === "off" ? "当前未启用（点开配置）" : mode === "ssh" ? "当前方式：SSH 反向隧道" : "当前方式：Cloudflare 隧道"}</summary>
<form method="post" action="/remote/config">
<div class="card">
  <label for="mode">方式</label>
  <select id="mode" name="mode">
    <option value="off"${mode === "off" ? " selected" : ""}>关闭（只在本机/局域网可用）</option>
    <option value="ssh"${mode === "ssh" ? " selected" : ""}>SSH 反向隧道（需要一台你能登录的服务器）</option>
    <option value="cloudflare"${mode === "cloudflare" ? " selected" : ""}>Cloudflare 隧道（零配置，不需要服务器）</option>
  </select>

  <label for="host">服务器地址</label>
  <input id="host" name="host" placeholder="203.0.113.10 或 vps.example.com" value="${esc(relay.host)}">

  <label for="user">用户名</label>
  <input id="user" name="user" placeholder="root" value="${esc(relay.user)}">

  <label for="password">密码</label>
  <input id="password" name="password" type="password" placeholder="留空则使用已有的 SSH 密钥" value="">

  <label for="sshPort">SSH 端口</label>
  <input id="sshPort" name="sshPort" type="number" min="1" max="65535" value="${esc(relay.sshPort ?? 22)}">

  <label for="remotePort">服务器上对外暴露的端口</label>
  <input id="remotePort" name="remotePort" type="number" min="1" max="65535" value="${esc(relay.remotePort ?? 8787)}">

  <label for="workerUrl">Cloudflare Worker 地址（登录入口）</label>
  <input id="workerUrl" name="workerUrl" placeholder="https://dsh-remote.你的子域.workers.dev" value="${esc(workerUrl)}">

  <label for="workerRegisterSecret">Worker 注册密钥</label>
  <input id="workerRegisterSecret" name="workerRegisterSecret" type="password" placeholder="${worker.registerSecret === "" ? "还没设置" : "已保存，留空则不改"}" value="">

  <div style="margin-top:18px"><button type="submit">保存并连接</button></div>
  <div class="note">
    保存后立即生效。SSH 方式首次会用密码登录并把本机公钥装到服务器上，之后就不再需要密码；
    服务器需要 <code>GatewayPorts clientspecified</code> 并在云平台安全组放行该端口。
    <br><br>填了 Worker 地址和注册密钥之后，隧道一连上就会把当前地址报给 Worker，手机只需打开 Worker 那个固定地址，
    输入用户名 <code>dsh</code> 和密码即可——不需要再带 <code>?k=</code>。
    <br><br>在电脑上的 dsh 里改更方便：<b>设置 → 远程访问</b>。
  </div>
</div>
</form>
</details>

<h2>怎么用</h2>
<div class="card">
<ol>
  <li>用手机相机扫上面第一个二维码，直接打开。</li>
  <li>在浏览器里「添加到主屏幕」，之后就是一个全屏 app，不用再输地址。</li>
  <li>要改中继或补项目，在电脑上的 dsh 里打开 <b>设置 → 远程访问</b>，或者用这一页。</li>
</ol>
<div class="note">公网入口有两道门：Worker 上的一次登录（用户名 + 密码），以及网关自己的访问密钥。两道都过得去才进得来。</div>
</div>

<div id="dshr-error" class="note" style="display:none;color:var(--warn)"></div>

</div>
<script>
/* Submit in place. A native form POST navigates (and a page opened with ?k=
   would lose its key), so intercept it: fetch, then swap the document without
   touching the URL. With JS off the plain form still works. */
(function () {
  document.addEventListener("submit", function (event) {
    var form = event.target;
    if (!(form instanceof HTMLFormElement)) return;
    event.preventDefault();

    var button = form.querySelector("button[type=submit]");
    var label = button ? button.textContent : "";
    if (button) { button.disabled = true; button.textContent = "处理中…"; }

    fetch(form.action, {
      method: "POST",
      body: new URLSearchParams(new FormData(form)).toString(),
      headers: { "content-type": "application/x-www-form-urlencoded" },
      credentials: "same-origin"
    }).then(function (response) {
      if (!response.ok) throw new Error("HTTP " + response.status);
      return response.text();
    }).then(function (html) {
      try {
        document.open();
        document.write(html);
        document.close();
      } catch (error) {
        location.reload();
      }
    }).catch(function (error) {
      if (button) { button.disabled = false; button.textContent = label; }
      var note = document.getElementById("dshr-error");
      if (note) { note.textContent = "保存失败：" + error.message; note.style.display = "block"; }
    });
  });
})();
</script>
</body></html>`;
}
