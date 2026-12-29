/**
 * The document every page this Worker renders is wrapped in.
 *
 * The Worker has no assets binding on purpose (see the login page's comment),
 * so the stylesheet cannot be a request: it is inlined here, once per response.
 *
 * The CSS below is a byte-identical copy of `public/remote-theme.css`, which is
 * the file the plugin serves for its own unlock and sign-out pages. One source
 * of truth, two runtimes. The Worker inlines this text, so:
 *
 *   edit it here → node worker/scripts/sync-theme.mjs → the file is rewritten
 *
 * `worker/test/theme.mjs` fails the suite when the two copies drift, when a
 * backtick sneaks into the sheet (it would close the template below), and when
 * a `${` does (it would be evaluated here and stay literal in the file).
 *
 * The values are dsh's own design tokens — same background, label ramp, borders,
 * radii and button treatment as the GUI these pages stand in front of.
 */

export const PAGE_CSS = String.raw`/*
 * The look of every page the remote side renders itself.
 *
 * The GUI is dsh's own and needs nothing from here. These pages are the ones
 * that stand *in front of* it — the Worker's login, pairing, waiting and
 * sign-out screens, the gateway's unlock and sign-out pages — and each is a
 * separate document with no access to the GUI's variables. Someone who signed
 * in here and then lands in the GUI should not feel the product change under
 * them, so this file copies dsh's own design system rather than inventing one.
 *
 * The values are dsh's --dsw-alias-* tokens flattened to concrete colours,
 * because there is no theme attribute on these documents to switch on — they
 * follow the operating system, exactly like dsh does in "system" mode:
 *
 *   --bg            alias-bg-base            (#fff          / #151517)
 *   --bg-raised     alias-bg-layer-1         (#fff          / #232324)
 *   --bg-sunken     alias-bg-module-platform (#f5f6f7        / #1b1b1c)
 *   --bg-overlay    alias-bg-overlay         (#e9ecf2        / #2c2c2e)
 *   --line          alias-border-l2          (#0000001a     / #ffffff1f)
 *   --fg            alias-label-primary      (#0f1115        / #f9fafb)
 *   --fg-dim        alias-label-secondary    (#61666b        / #cfd3d6)
 *   --fg-faint      alias-label-tertiary     (#81858c        / #adb2b8)
 *   --brand         alias-brand-primary      (#0f1115        / #f9fafb)
 *   --accent        static-deepseek-500/450  (#4176e6        / #5686fe)
 *   --ok/--warn/--err  state-success/warn/error
 *
 * Radii are dsh's (4/8/12/16/20/28) and so is the font stack.
 *
 * worker/src/theme.ts is the source of truth: the Worker has no assets binding,
 * so its pages inline this text. The plugin's public/remote-theme.css is
 * generated from it by worker/scripts/sync-theme.mjs, and worker/test/theme.mjs
 * fails when the two drift — edit this file, then run the sync script.
 */

:root {
  color-scheme: light dark;

  /* surfaces */
  --bg: #ffffff;
  --bg-raised: #ffffff;
  --bg-sunken: #f5f6f7;
  --bg-overlay: #e9ecf2;

  /* lines: the ramp dsh uses for card edges and dividers */
  --line-soft: #0000000a;
  --line: #0000001a;
  --line-strong: #00000029;

  /* labels */
  --fg: #0f1115;
  --fg-dim: #61666b;
  --fg-faint: #81858c;

  /* brand and state */
  --brand: #0f1115;
  --brand-fg: #ffffff;
  --accent: #4176e6;
  --accent-soft: #e5f0ff;
  --ok: #22c55e;
  --warn: #f59e0b;
  --err: #ef4444;

  /* shape and type */
  --radius-xs: 4px;
  --radius-sm: 8px;
  --radius-md: 12px;
  --radius-lg: 16px;
  --radius-xl: 20px;
  --radius-panel: 28px;
  --radius: 16px;
  --tap: 44px;
  --font: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB",
    "Microsoft YaHei", "Helvetica Neue", Helvetica, Arial, sans-serif;
  --mono: "SF Mono", "JetBrains Mono", "Fira Code", Consolas, "Liberation Mono", Menlo,
    Courier, "PingFang SC", "Microsoft YaHei";
}

@media (prefers-color-scheme: dark) {
  :root {
    --bg: #151517;
    --bg-raised: #232324;
    --bg-sunken: #1b1b1c;
    --bg-overlay: #2c2c2e;

    --line-soft: #ffffff0f;
    --line: #ffffff1f;
    --line-strong: #ffffff29;

    --fg: #f9fafb;
    --fg-dim: #cfd3d6;
    --fg-faint: #adb2b8;

    /* dsh's primary button inverts with the theme: white on dark. */
    --brand: #f9fafb;
    --brand-fg: #0f1115;
    --accent: #5686fe;
    --accent-soft: #283142;
    --ok: #4ed17e;
    --warn: #f7ad31;
    --err: #f25a5a;
  }
}

/* ── base ────────────────────────────────────────────────────────────────── */

* {
  box-sizing: border-box;
}

html,
body {
  margin: 0;
  padding: 0;
}

body {
  background: var(--bg);
  color: var(--fg);
  font: 15px/1.55 var(--font);
  -webkit-font-smoothing: antialiased;
  -webkit-tap-highlight-color: transparent;
}

a {
  color: var(--accent);
  text-decoration: none;
}

h1 {
  margin: 0 0 6px;
  font-size: 19px;
  line-height: 1.35;
  font-weight: 600;
  letter-spacing: -0.01em;
}

h2 {
  margin: 0 0 8px;
  font-size: 13px;
  font-weight: 600;
  letter-spacing: 0.02em;
  color: var(--fg-dim);
}

p {
  margin: 0 0 14px;
}

code,
.mono {
  font-family: var(--mono);
  font-size: 12.5px;
}

code {
  padding: 1px 5px;
  border: 1px solid var(--line-soft);
  border-radius: var(--radius-xs);
  background: var(--bg-sunken);
}

label {
  display: block;
  margin: 14px 0 6px;
  font-size: 12.5px;
  color: var(--fg-dim);
}

input,
select,
textarea {
  width: 100%;
  height: var(--tap);
  padding: 0 12px;
  font: inherit;
  font-size: 15px;
  color: var(--fg);
  background: var(--bg);
  border: 1px solid var(--line);
  border-radius: var(--radius-md);
}

input:focus,
select:focus,
textarea:focus {
  outline: none;
  border-color: var(--accent);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--accent) 20%, transparent);
}

/* ── the standing-in pages ──────────────────────────────────────────────────
 *
 * Everything below is the kit the login, pairing, waiting and sign-out screens
 * are built from: one centred card, one wordmark, one button treatment. It is
 * prefixed auth- so it can sit in the same stylesheet as an app-chrome page
 * without the two restyling each other.
 */

.auth {
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: 100vh;
  min-height: 100dvh;
  padding: calc(24px + env(safe-area-inset-top, 0px)) calc(20px + env(safe-area-inset-right, 0px))
    calc(24px + env(safe-area-inset-bottom, 0px)) calc(20px + env(safe-area-inset-left, 0px));
}

.auth-card {
  width: 100%;
  max-width: 380px;
  padding: 24px 22px 20px;
  border: 1px solid var(--line);
  border-radius: var(--radius-xl);
  background: var(--bg-raised);
}

/* dsh's boot screen wordmark: small, spaced, quiet. It is the one thing that
   tells someone "this is the same product as the app you are about to open". */
.auth-mark {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 16px;
  font-size: 15px;
  font-weight: 600;
  letter-spacing: 0.08em;
  color: var(--fg);
}

.auth-mark::before {
  content: "";
  width: 16px;
  height: 16px;
  flex: none;
  border-radius: 50%;
  background: var(--brand);
}

.auth-sub {
  margin: 0 0 18px;
  font-size: 13px;
  color: var(--fg-dim);
}

.auth-hint {
  margin: 14px 0 0;
  font-size: 12px;
  line-height: 1.5;
  color: var(--fg-faint);
}

.auth-note {
  margin: 16px 0 0;
  padding-top: 14px;
  border-top: 1px solid var(--line-soft);
  font-size: 12px;
  line-height: 1.5;
  color: var(--fg-faint);
}

.auth-err {
  margin: 0 0 14px;
  padding: 9px 11px;
  border: 1px solid var(--err);
  border-radius: var(--radius-sm);
  color: var(--err);
  font-size: 13px;
}

.auth-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 100%;
  height: var(--tap);
  margin-top: 20px;
  padding: 0 16px;
  font: inherit;
  font-size: 15px;
  font-weight: 600;
  color: var(--brand-fg);
  background: var(--brand);
  border: 1px solid var(--brand);
  border-radius: var(--radius-md);
  cursor: pointer;
}

.auth-btn:active {
  transform: translateY(1px);
}

.auth-btn:disabled {
  opacity: 0.55;
  cursor: default;
}

.auth-btn--quiet {
  color: var(--fg);
  background: transparent;
  border-color: var(--line-strong);
  font-weight: 500;
}

/* The six digits the pairing page shows. Monospace and large on purpose: this
   is a code that gets read off one screen and typed on another. */
.auth-code {
  display: flex;
  gap: 8px;
  justify-content: center;
  margin: 20px 0 12px;
}

.auth-code span {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 42px;
  height: 54px;
  border: 1px solid var(--line-strong);
  border-radius: var(--radius-md);
  background: var(--bg-sunken);
  font: 600 24px/1 var(--mono);
}

.auth-spin {
  width: 22px;
  height: 22px;
  margin: 0 auto 16px;
  border: 2px solid var(--line);
  border-top-color: var(--brand);
  border-radius: 50%;
  animation: auth-turn 0.85s linear infinite;
}

@keyframes auth-turn {
  to {
    transform: rotate(360deg);
  }
}

@media (prefers-reduced-motion: reduce) {
  .auth-spin {
    animation: none;
  }
}

.auth-steps {
  margin: 14px 0 0;
  padding-left: 18px;
  color: var(--fg-dim);
  font-size: 12.5px;
}

.auth-steps li {
  margin: 5px 0;
}

.auth-live {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  color: var(--fg-dim);
  font-size: 12.5px;
}

.auth-live::before {
  content: "";
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--warn);
  animation: auth-pulse 1.4s ease-in-out infinite;
}

@keyframes auth-pulse {
  0%,
  100% {
    opacity: 0.35;
  }
  50% {
    opacity: 1;
  }
}

/* ── the status page ────────────────────────────────────────────────────────
 *
 * One state line, then facts. It borrows the auth card so it reads as the same
 * product; the only new primitives are the state dot and a two-column
 * definition list that has to survive a 320px-wide phone.
 */

.status-hero {
  display: flex;
  align-items: center;
  gap: 9px;
  margin: 2px 0 0;
}

.status-dot {
  flex: none;
  width: 9px;
  height: 9px;
  border-radius: 50%;
  background: var(--fg-faint);
}

.status-hero[data-state="online"] .status-dot {
  background: var(--ok);
  box-shadow: 0 0 0 4px color-mix(in srgb, var(--ok) 18%, transparent);
}

.status-hero[data-state="offline"] .status-dot {
  background: var(--err);
  box-shadow: 0 0 0 4px color-mix(in srgb, var(--err) 16%, transparent);
}

.status-hero-label {
  font-size: 15px;
  font-weight: 600;
}

.status-hero-note {
  min-width: 0;
  color: var(--fg-faint);
  font-size: 12.5px;
}

.status-rows {
  margin: 16px 0 0;
  border-top: 1px solid var(--line-soft);
}

.status-row {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 14px;
  padding: 9px 0;
  border-bottom: 1px solid var(--line-soft);
}

.status-row dt {
  flex: none;
  margin: 0;
  color: var(--fg-dim);
  font-size: 12.5px;
}

.status-row dd {
  min-width: 0;
  margin: 0;
  font-size: 13px;
  text-align: right;
  overflow-wrap: anywhere;
}

.status-actions {
  display: flex;
  flex-direction: column;
  gap: 10px;
  margin-top: 18px;
}

.status-actions .auth-btn {
  margin-top: 0;
}
`;

/**
 * Wrap one page body in the shared document.
 *
 * `theme-color` is declared twice with media queries so the phone's browser
 * chrome matches the page in either scheme. No manifest: these are screens a
 * device passes through once, not something to install.
 */
export function page(input: { title: string; body: string }): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="light dark">
<meta name="robots" content="noindex, nofollow">
<meta name="theme-color" content="#ffffff" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#151517" media="(prefers-color-scheme: dark)">
<title>${input.title}</title>
<style>${PAGE_CSS}</style>
</head>
<body>
${input.body}
</body>
</html>`;
}
