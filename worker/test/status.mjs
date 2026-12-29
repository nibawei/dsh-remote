/**
 * Unit tests for the `/status` page.
 *
 * The route needs a live Worker and a signed-in cookie, so the properties worth
 * pinning down are tested at the renderer instead: the wording of a state, the
 * JSON shape a script reads, and — most importantly — that nothing reaching the
 * page can inject markup.
 *
 * Run: node test/status.mjs
 */
import { register } from "node:module";
import assert from "node:assert/strict";

register(new URL("./ts-resolve.mjs", import.meta.url));
const status = await import("../src/status.ts");

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  console.log(`  ok  ${name}`);
}

/** A healthy, paired, connected reading. */
const base = {
  online: true,
  lastSeen: 1_700_000_000_000,
  paired: true,
  keyExpiresAt: 1_700_000_000_000 + 173 * 86_400_000,
  daysLeft: 173,
  shellVersion: "a1b2c3d4",
  account: "dsh",
  entry: "dsh.example.com",
  colo: "HKG",
  country: "HK",
  now: 1_700_000_000_000 + 12_000,
};

console.log("status");

check("humanAgo: never seen", () => {
  assert.equal(status.humanAgo(0, base.now), "从未");
  assert.equal(status.humanAgo(Number.NaN, base.now), "从未");
});

check("humanAgo: seconds, minutes, hours, days", () => {
  const now = 1_700_000_000_000;
  assert.equal(status.humanAgo(now - 4_000, now), "刚刚");
  assert.equal(status.humanAgo(now - 42_000, now), "42 秒前");
  assert.equal(status.humanAgo(now - 90_000, now), "2 分钟前");
  assert.equal(status.humanAgo(now - 3 * 3_600_000, now), "3 小时前");
  assert.equal(status.humanAgo(now - 2 * 86_400_000, now), "2 天前");
});

check("humanAgo: a clock skewed into the future reads as just now", () => {
  const now = 1_700_000_000_000;
  assert.equal(status.humanAgo(now + 60_000, now), "刚刚");
});

check("keyState: the four states", () => {
  assert.equal(status.keyState({ paired: true, keyExpiresAt: 1, daysLeft: 173 }), "已配对 · 剩 173 天");
  assert.equal(status.keyState({ paired: true, keyExpiresAt: 1, daysLeft: 0 }), "已配对");
  assert.equal(status.keyState({ paired: false, keyExpiresAt: 0, daysLeft: 0 }), "未配对");
  assert.equal(status.keyState({ paired: false, keyExpiresAt: 1, daysLeft: 0 }), "已过期");
});

check("statusPayload: the script-readable shape", () => {
  const payload = status.statusPayload(base);
  assert.equal(payload.ok, true);
  assert.equal(payload.online, true);
  assert.equal(payload.paired, true);
  assert.equal(payload.daysLeft, 173);
  assert.equal(payload.shellVersion, "a1b2c3d4");
  assert.equal(payload.entry, "dsh.example.com");
  assert.equal(payload.lastSeenAgoMs, 12_000);
  assert.deepEqual(payload.edge, { colo: "HKG", country: "HK" });
  assert.equal(typeof payload.now, "number");
});

check("statusPayload: a machine never seen reports no age instead of a huge one", () => {
  const payload = status.statusPayload({ ...base, lastSeen: 0, online: false });
  assert.equal(payload.lastSeenAgoMs, null);
  assert.equal(payload.online, false);
});

check("renderStatus: online carries the online state and hides the offline advice", () => {
  const html = status.renderStatus(base);
  assert.match(html, /class="status-hero" data-state="online"/);
  assert.match(html, />在线</);
  // Rendered but hidden: the page's poll flips it in place, without a reload.
  assert.match(html, /data-live-block="offline" hidden/);
  assert.match(html, /已配对 · 剩 173 天/);
  assert.match(html, /HKG · HK/);
  assert.match(html, /a1b2c3d4/);
});

check("renderStatus: offline says so and explains the five-minute window", () => {
  const html = status.renderStatus({ ...base, online: false, lastSeen: base.now - 4 * 60_000 });
  assert.match(html, /class="status-hero" data-state="offline"/);
  assert.match(html, />离线</);
  assert.match(html, /4 分钟前有过心跳/);
  assert.match(html, /一直是红的/);
  assert.doesNotMatch(html, /data-live-block="offline" hidden/);
  // The stylesheet legitimately mentions both states; only the element matters.
  assert.doesNotMatch(html, /class="status-hero" data-state="online"/);
});

check("renderStatus: no heartbeat yet is not the same as long ago", () => {
  const html = status.renderStatus({ ...base, online: false, lastSeen: 0 });
  assert.match(html, /还没有收到过网关的心跳/);
});

check("renderStatus: unpaired points at the pairing flow", () => {
  const html = status.renderStatus({ ...base, paired: false, keyExpiresAt: 0, daysLeft: 0 });
  assert.match(html, /未配对/);
  assert.match(html, /重新配对/);
  assert.doesNotMatch(html, /密钥到期/);
});

check("renderStatus: the expiry row exists only when a key exists", () => {
  assert.match(status.renderStatus(base), /密钥到期/);
  assert.doesNotMatch(status.renderStatus({ ...base, paired: false, keyExpiresAt: 0, daysLeft: 0 }), /密钥到期/);
});

check("renderStatus: the page keeps itself current without a reload", () => {
  const html = status.renderStatus(base);
  assert.match(html, /\/status\?format=json/);
  assert.match(html, /visibilitychange/);
  assert.match(html, /data-ts="\d+"/);
});

check("renderStatus: markup-neutralises everything it interpolates", () => {
  const html = status.renderStatus({
    ...base,
    entry: '"><script>alert(1)</script>',
    account: "dsh' onload='x",
    shellVersion: "<img src=x onerror=alert(1)>",
  });
  assert.ok(!html.includes("<script>alert(1)</script>"), "hostile entry reached the document raw");
  assert.ok(!html.includes("<img src=x onerror=alert(1)>"), "hostile version reached the document raw");
  assert.ok(!html.includes("onload='x"), "hostile account reached the document raw");
  assert.match(html, /&quot;&gt;&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
});

check("renderStatus: no secret-looking material is rendered", () => {
  const html = status.renderStatus(base);
  for (const forbidden of ["REGISTER_SECRET", "accessKey", "PASSWORD_SHA512", "x-dsh-remote-key"]) {
    assert.ok(!html.includes(forbidden), `page leaked ${forbidden}`);
  }
});

console.log(`\n${passed} checks passed`);
