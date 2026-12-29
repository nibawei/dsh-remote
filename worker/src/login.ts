/**
 * The sign-in page served at the edge.
 *
 * Self-contained on purpose: the Worker holds no assets binding, so the page is
 * one string with its stylesheet inlined, no build step and one request. It is
 * opened on a phone, often over a slow relay, and it has exactly one job.
 *
 * The markup is the shared auth card from `theme.ts` — the same one the
 * gateway's unlock page and this Worker's pairing screen use — because a device
 * that signs in here is about to land in dsh's GUI and the handover should not
 * look like two different products.
 */

import { page } from "./theme";

const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

function esc(value: unknown): string {
  return String(value ?? "").replace(/[&<>"']/g, (char) => ESCAPES[char]);
}

/**
 * @param input.error - message to show above the form.
 * @param input.next - same-site path to return to after signing in.
 * @param input.account - prefill, so a failed attempt does not lose the name.
 */
export function renderLogin(input: { error?: string; next?: string; account?: string } = {}): string {
  return page({
    title: "登录 · dsh",
    body: `<div class="auth"><div class="auth-card">
  <div class="auth-mark">dsh</div>
  <h1>登录</h1>
  <p class="auth-sub">这台机器的 DeepSeek Harness 需要先登录。</p>
  ${input.error === undefined ? "" : `<p class="auth-err">${esc(input.error)}</p>`}
  <form method="post" action="/__login">
    <input type="hidden" name="next" value="${esc(input.next ?? "/")}">
    <label for="account">用户名</label>
    <input id="account" name="account" autocomplete="username" autocapitalize="none"
           autocorrect="off" spellcheck="false" value="${esc(input.account ?? "")}" required>
    <label for="password">密码</label>
    <input id="password" name="password" type="password" autocomplete="current-password" required>
    <button class="auth-btn" type="submit">登录</button>
  </form>
  <p class="auth-note">登录状态保持 7 天。这里挡的是公网入口；网关自己还有一把访问密钥。</p>
</div></div>`,
  });
}
