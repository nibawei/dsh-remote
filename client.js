/*
 * dsh-remote — the settings page in the GUI.
 *
 * One registration: `settings.section`, the 远程访问 page, where the relay is
 * configured and the addresses are handed out.
 *
 * The pairing prompt is deliberately not here. It lives in the injected script
 * (`public/remote-mobile.js`), which the host inlines into every document, so it
 * exists in any window without depending on a React slot being mounted — the
 * lesson from shipping this prompt through `shell.overlay` and finding it never
 * mounted.
 *
 * Talks to the same `/remote/api/*` endpoints the standalone settings page uses,
 * so both surfaces stay in step. Loaded by the shell's module loader; React
 * comes from the browser module table. Styling uses only dsw theme tokens (each
 * with a fallback) so the page follows light/dark.
 */

window.__ModuleLoader__.load({
  id: "dsh-remote",
  factory(require) {
    const React = require("react");
    const h = React.createElement;
    const { useState, useEffect, useCallback, useRef } = React;

    /* Every theme token carries a fallback, and the primary button's colours
       are hard-coded. `--dsw-alias-*` is not guaranteed to be defined in the
       frame this page renders in — when it is missing, `background: var(...)`
       is an invalid declaration and the button falls back to a white UA
       default with white text. */
    const BASE_CSS = `
.dshr, .dshr * { box-sizing: border-box; }
.dshr { display: flex; flex-direction: column; gap: 16px; padding: 4px 0 32px; max-width: 620px; min-width: 0; }
.dshr h3 { margin: 0; font-size: 15px; font-weight: 600; color: var(--dsw-alias-label-primary, #e7ebf3); }
.dshr p { margin: 0; font-size: 13px; line-height: 1.6; color: var(--dsw-alias-label-secondary, #8b95a7); }
.dshr-card { padding: 14px 16px; border: 1px solid var(--dsw-alias-border-l1, #252b36); border-radius: 12px;
  background: var(--dsw-alias-bg-layer-1, #161a21); display: flex; flex-direction: column; gap: 10px;
  min-width: 0; overflow-wrap: anywhere; }
.dshr-row { display: flex; align-items: baseline; gap: 8px; font-size: 13px; flex-wrap: wrap; min-width: 0; }
.dshr-k { flex: 0 0 auto; color: var(--dsw-alias-label-secondary, #8b95a7); }
.dshr-v { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12.5px;
  color: var(--dsw-alias-label-primary, #e7ebf3); word-break: break-all; min-width: 0; overflow-wrap: anywhere; }
.dshr-pill { padding: 1px 9px; border-radius: 999px; border: 1px solid var(--dsw-alias-border-l1, #252b36);
  font-size: 12px; color: var(--dsw-alias-label-secondary, #8b95a7); }
.dshr-pill.on { color: #3fb27f; border-color: #3fb27f; }
.dshr-pill.off { color: #d9a441; border-color: #d9a441; }
.dshr label { display: block; font-size: 12.5px; color: var(--dsw-alias-label-secondary, #8b95a7); margin-bottom: 5px; }
.dshr input, .dshr select { width: 100%; height: 34px; padding: 0 10px; font: inherit; font-size: 13px;
  color: var(--dsw-alias-label-primary, #e7ebf3); background: var(--dsw-alias-bg-layer-2, #1b2130);
  border: 1px solid var(--dsw-alias-border-l1, #252b36); border-radius: 8px; }
.dshr input:focus, .dshr select:focus { outline: none; border-color: #3f63f5; }
.dshr-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
.dshr-actions { display: flex; align-items: center; gap: 10px; margin-top: 2px; flex-wrap: wrap; }
.dshr button { height: 34px; padding: 0 14px; font: inherit; font-size: 13px; border-radius: 8px; cursor: pointer;
  border: 1px solid var(--dsw-alias-border-l1, #39445a); background: var(--dsw-alias-bg-layer-2, #1c2333);
  color: var(--dsw-alias-label-primary, #e8ecf5); }
.dshr button.primary { background: #3f63f5 !important; border-color: #3f63f5 !important; color: #ffffff !important;
  font-weight: 600; text-shadow: 0 1px 1px rgba(0,0,0,.22); }
.dshr button:hover { filter: brightness(1.1); }
.dshr button:disabled { opacity: .55; cursor: default; }
.dshr-note { font-size: 12px; color: var(--dsw-alias-label-secondary, #8b95a7); }
.dshr-err { font-size: 12.5px; color: #ff7a7a; }
.dshr-ok { color: #3fb27f; font-weight: 600; }
.dshr-bad { color: #ff7a7a; }
.dshr-wait { color: #d9a441; }
.dshr-ok-card { border-color: #3fb27f !important; }
.dshr-warn-card { border-color: #d9a441 !important; }
/* In the phone's 67px content lane a long URL broke into five-character
   fragments. Smaller type plus break-anywhere keeps it readable, and the QR
   above it is the primary way in anyway. */
.dshr-url { display: block; padding: 8px 10px; border-radius: 8px; font-size: 11px; line-height: 1.45;
  word-break: break-all; overflow-wrap: anywhere; min-width: 0; max-width: 100%;
  font-family: ui-monospace, Menlo, monospace; background: var(--dsw-alias-bg-layer-2, #1b2130);
  border: 1px solid var(--dsw-alias-border-l1, #252b36); color: var(--dsw-alias-label-primary, #e7ebf3); }
.dshr-qrbox { display: flex; align-items: center; gap: 14px; margin-top: 2px; flex-wrap: wrap; min-width: 0; }
.dshr-qr { width: 124px; height: 124px; max-width: 100%; flex: 0 0 auto; border-radius: 10px; background: #ffffff; padding: 6px; }
/*
 * These rows live inside whatever width the host's settings pane gives them.
 * On a phone in portrait that measured 67px — the harness's nav takes the rest
 * — and a fixed min-width on a title or a fixed-width QR box then pushed the
 * content past its own container (16 overflowing elements, scrollWidth 150 in
 * a 67px box). Everything below wraps or shrinks instead of asserting a width.
 */
.dshr-plist { display: flex; flex-direction: column; gap: 5px; margin-top: 2px; min-width: 0; }
.dshr-toggle { display: flex; align-items: center; gap: 8px; font-size: 12.5px; cursor: pointer;
  color: var(--dsw-alias-label-secondary, #8b95a7); }
.dshr-toggle input { width: 15px; height: 15px; accent-color: #3f63f5; cursor: pointer; }
.dshr-pline { display: flex; align-items: baseline; gap: 8px; font-size: 13px; flex-wrap: wrap; min-width: 0; }
.dshr-ptitle { font-family: ui-monospace, Menlo, monospace; font-size: 12.5px;
  color: var(--dsw-alias-label-primary, #e7ebf3); flex: 1 1 auto; min-width: 0;
  overflow-wrap: anywhere; }

/* One disclosure per subject instead of one always-open block: the page tells
   the story in four lines and keeps everything else one click away. */
.dshr-fold { border: 1px solid var(--dsw-alias-border-l1, #252b36); border-radius: 10px;
  background: var(--dsw-alias-bg-layer-2, #1b2130); padding: 2px 12px; min-width: 0; }
.dshr-fold > summary { cursor: pointer; padding: 9px 0; font-size: 12.5px; list-style: none;
  color: var(--dsw-alias-label-secondary, #8b95a7); }
.dshr-fold > summary::-webkit-details-marker { display: none; }
.dshr-fold > summary::before { content: "▸ "; }
.dshr-fold[open] > summary::before { content: "▾ "; }
.dshr-fold[open] > summary { border-bottom: 1px solid var(--dsw-alias-border-l1, #252b36); margin-bottom: 10px; }
.dshr-fold > *:not(summary) { margin-bottom: 10px; }
`;

    /*
     * The pairing dialog. The overlay slot is a click-through layer, so the
     * scrim opts back into pointer events; without it the dialog would look
     * modal and behave like a ghost.
     *
     * A sheet of its own, deliberately: the dialog is rendered by a second
     * registration, so the settings page's stylesheet may never have been on
     * the page at the moment it appears. It also declares everything it needs
     * instead of inheriting from `.dshr` — the overlay dialog is not a
     * descendant of that root, and a shared `.dshr input` rule would leave it
     * with UA defaults (a white field on a dark page, the exact failure the
     * theme-token notes at the top are about).
     */
    const DIALOG_CSS = `
.dshr-scrim { position: fixed; inset: 0; z-index: 2147483000; display: flex; align-items: center;
  justify-content: center; padding: 20px; background: rgba(6,8,12,.62); pointer-events: auto; }
.dshr-dialog { width: 100%; max-width: 360px; padding: 20px 20px 16px; border-radius: 16px; display: flex;
  flex-direction: column; gap: 10px; color: var(--dsw-alias-label-primary, #e7ebf3);
  background: var(--dsw-alias-bg-layer-1, #161a21);
  border: 1px solid var(--dsw-alias-border-l1, #252b36); box-shadow: 0 24px 64px rgba(0,0,0,.5); }
.dshr-dialog h3 { margin: 0; font-size: 16px; font-weight: 600; }
.dshr-dialog p { margin: 0; font-size: 12.5px; line-height: 1.6; color: var(--dsw-alias-label-secondary, #8b95a7); }
.dshr-dialog .dshr-err { font-size: 12.5px; color: #ff7a7a; }
.dshr-dialog input { width: 100%; height: 52px; padding: 0 12px; text-align: center;
  letter-spacing: .4em; text-indent: .4em; font: 600 21px/1 ui-monospace, Menlo, monospace;
  color: var(--dsw-alias-label-primary, #e7ebf3); background: var(--dsw-alias-bg-layer-2, #1b2130);
  border: 1px solid var(--dsw-alias-border-l1, #252b36); border-radius: 10px; }
.dshr-dialog input:focus { outline: none; border-color: #3f63f5; }
.dshr-dialog .dshr-actions { display: flex; align-items: center; gap: 10px; margin-top: 4px; flex-wrap: wrap; }
.dshr-dialog button { height: 40px; padding: 0 16px; font: inherit; font-size: 13px; border-radius: 10px;
  cursor: pointer; border: 1px solid var(--dsw-alias-border-l1, #39445a);
  background: var(--dsw-alias-bg-layer-2, #1c2333); color: var(--dsw-alias-label-primary, #e8ecf5); }
.dshr-dialog button.primary { background: #3f63f5 !important; border-color: #3f63f5 !important;
  color: #ffffff !important; font-weight: 600; text-shadow: 0 1px 1px rgba(0,0,0,.22); }
.dshr-dialog button:hover { filter: brightness(1.1); }
.dshr-dialog button:disabled { opacity: .55; cursor: default; }
`;

    /** Everything the settings page draws, dialog included (it can open there). */
    const CSS = BASE_CSS + DIALOG_CSS;


    const MODES = [
      { value: "off", label: "关闭（只在本机 / 局域网可用）" },
      { value: "ssh", label: "SSH 反向隧道（需要一台你能登录的服务器）" },
      { value: "cloudflare", label: "Cloudflare 隧道（零配置，不需要服务器）" },
    ];

    function Pill({ on, children }) {
      return h("span", { className: "dshr-pill" + (on ? " on" : " off") }, children);
    }

    /**
     * The edge's pairing reasons, in words.
     *
     * These come from the relay object's `pair-failed` frame, where they are
     * wire tokens. Showing `too-many-attempts` to a person is how a security
     * decision reads as a bug.
     */
    const PAIR_ERRORS = {
      "wrong-code": "配对码不对，看手机上那 6 位。",
      "code-expired": "这个配对码已经失效了，在手机上刷新页面拿一个新的。",
      "too-many-attempts": "错太多次了，这个码已经作废；在手机上刷新页面拿一个新的。",
      "bad-envelope": "配对请求格式不对，再试一次。",
      "link-down": "还没连上远端，等链路恢复再试。",
      "timeout": "远端没有回应，稍后再试。",
    };

    function Row({ label, children }) {
      return h("div", { className: "dshr-row" }, h("span", { className: "dshr-k" }, label), children);
    }

    function Field({ label, children }) {
      return h("div", null, h("label", null, label), children);
    }

    /**
     * The code for one URL.
     *
     * The server draws it: this half is loaded as plain JavaScript by the
     * module loader and cannot import the encoder. Scanning beats typing a
     * forty-three-character key on a phone keyboard.
     */
    function Qr({ url, note }) {
      return h("div", { className: "dshr-qrbox" },
        h("img", {
          className: "dshr-qr",
          src: "/remote/api/qr?text=" + encodeURIComponent(url),
          alt: "扫码打开",
          loading: "lazy",
        }),
        h("span", { className: "dshr-note" }, note ?? "手机相机直接扫这个，不用输密钥。")
      );
    }

    /** One collapsible block: a summary line and its contents. */
    function Fold({ summary, open, children }) {
      return h("details", { className: "dshr-fold", open: open === true },
        h("summary", null, summary),
        children
      );
    }

    /**
     * The six-digit prompt.
     *
     * The host seals the access key under this code before sending it, so the
     * secret is never on the wire in the clear — this half only carries digits.
     * Submission happens on the sixth digit: the code is exactly six, and
     * making the user reach for a button after typing six digits is a step that
     * earns nothing.
     */
    function PairDialog({ reason, onDone, onDismiss }) {
      const [code, setCode] = useState("");
      const [busy, setBusy] = useState(false);
      const [error, setError] = useState("");
      const field = useRef(undefined);
      const inFlight = useRef(false);

      useEffect(() => {
        const node = field.current;
        if (node !== undefined && typeof node.focus === "function") node.focus();
      }, []);

      const dismiss = onDismiss ?? (() => {});

      useEffect(() => {
        // Escape and the scrim do the same thing. A modal that can only be
        // left by finding a small button is a modal people feel trapped in.
        const onKey = (event) => {
          if (event.key === "Escape") dismiss();
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
      }, [dismiss]);

      const send = useCallback((digits) => {
        if (inFlight.current) return;
        inFlight.current = true;
        setBusy(true);
        setError("");
        fetch("/remote/api/pair", {
          method: "POST",
          credentials: "same-origin",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ code: digits }),
        })
          .then((res) => res.json().catch(() => ({})).then((data) => {
            if (!res.ok || data.ok !== true) {
              // `reason` first: it is the stable token the message map is keyed
              // by, while `error` is prose that may be reworded.
              throw new Error(data.reason || data.error || "HTTP " + res.status);
            }
            // Success closes the prompt; the caller decides what to show next.
            onDone?.();
          }))
          .catch((e) => {
            inFlight.current = false;
            setCode("");
            setError(PAIR_ERRORS[e.message] ?? "配对失败：" + e.message);
          })
          .finally(() => setBusy(false));
      }, [onDone]);

      const change = (raw) => {
        const digits = String(raw ?? "").replace(/\D/gu, "").slice(0, 6);
        setCode(digits);
        setError("");
        if (digits.length === 6) send(digits);
      };

      return h("div", {
        className: "dshr-scrim",
        role: "dialog",
        "aria-modal": "true",
        // A click on the scrim dismisses, like every other modal in the app.
        onClick: dismiss,
      },
        // The dialog's own sheet: this component is also mounted by the
        // frame-wide watcher, where the settings page's styles never rendered.
        h("style", null, DIALOG_CSS),
        h("div", { className: "dshr-dialog", onClick: (event) => event.stopPropagation() },
          h("h3", null, reason === "expired" ? "访问密钥已过期" : "远端需要配对"),
          h("p", null, reason === "expired"
            ? "公网入口已经打不开了。在手机上打开公网地址，登录后页面会显示一个 6 位配对码——把它填进来。"
            : "远端还没有这台机器的访问密钥。在手机上打开公网地址，登录后页面会显示一个 6 位配对码。"),
          h("input", {
            ref: field,
            value: code,
            inputMode: "numeric",
            autoComplete: "one-time-code",
            placeholder: "000000",
            maxLength: 6,
            disabled: busy,
            "aria-label": "6 位配对码",
            onChange: (event) => change(event.target.value),
          }),
          error === "" ? null : h("p", { className: "dshr-err" }, error),
          h("div", { className: "dshr-actions" },
            h("button", {
              type: "button",
              className: "primary",
              disabled: busy || code.length !== 6,
              onClick: () => send(code),
            }, busy ? "配对中…" : "配对"),
            h("button", { type: "button", onClick: dismiss, disabled: busy }, "稍后")
          )
        )
      );
    }

    function RemoteAccess() {
      const [state, setState] = useState(null);
      const [draft, setDraft] = useState(null);
      const [busy, setBusy] = useState(false);
      const [note, setNote] = useState("");
      const [loadError, setLoadError] = useState("");
      const [actionError, setActionError] = useState("");
      const timer = useRef(undefined);
      const noteTimer = useRef(undefined);
      // The manual prompt, for someone who is reading the settings page when
      // the code appears and would rather not wait for the automatic one.
      const [manualPair, setManualPair] = useState(false);
      const error = actionError === "" ? loadError : actionError;

      /**
       * Take a server snapshot.
       *
       * `syncDraft` is the whole point: the status strip polls every few
       * seconds, and populating the form from a poll would overwrite whatever
       * the user is editing — a selection made in the dropdown would spring
       * back to the stored value within one poll interval. Only the initial
       * load and an explicit save may touch the form.
       */
      const adopt = useCallback((data, syncDraft) => {
        // The 4 s poll would otherwise wipe the edge reading, which is fetched
        // separately and far more rarely — it costs a request through
        // Cloudflare, so it is never polled.
        setState((previous) => ({ ...data, edge: previous === null || previous === undefined ? undefined : previous.edge }));
        if (syncDraft !== true) return;
        setDraft({
          mode: data.relay.mode,
          host: data.relay.host,
          user: data.relay.user,
          sshPort: data.relay.sshPort,
          remotePort: data.relay.remotePort,
          password: "",
          workerUrl: (data.worker ?? {}).url ?? "",
          // Never populated from the server: it comes back masked, and an
          // empty field is what tells the host to keep the stored secret.
          workerRegisterSecret: "",
        });
      }, []);

      const load = useCallback(async (syncDraft) => {
        try {
          const res = await fetch("/remote/api/config", { credentials: "same-origin" });
          if (!res.ok) throw new Error("HTTP " + res.status);
          adopt(await res.json(), syncDraft);
          setLoadError("");
        } catch (e) {
          setLoadError("读取配置失败：" + e.message);
        }
      }, [adopt]);

      useEffect(() => {
        load(true);
        timer.current = setInterval(() => load(false), 4000);
        return () => {
          clearInterval(timer.current);
          clearTimeout(noteTimer.current);
        };
      }, [load]);

      /**
       * Ask the edge what it sees, once, when this page is opened.
       *
       * The plugin knows whether its own socket is up; the Worker answers a
       * different question (has it heard a heartbeat lately). Opening the
       * settings page is exactly when a disagreement between those two is the
       * most useful thing to show — so it is fetched here, nowhere else, and
       * rendered under 诊断 rather than at the top.
       */
      useEffect(() => {
        let cancelled = false;
        fetch("/remote/api/edge", { credentials: "same-origin" })
          .then((res) => (res.ok ? res.json() : Promise.reject(new Error("HTTP " + res.status))))
          .then((edge) => {
            if (cancelled) return;
            setState((previous) => (previous === null ? previous : { ...previous, edge }));
          })
          .catch(() => {
            if (cancelled) return;
            setState((previous) => (previous === null ? previous : { ...previous, edge: { ok: false } }));
          });
        return () => { cancelled = true; };
      }, []);

      /** Show a temporary confirmation instead of one that never expires. */
      const flashNote = useCallback((message) => {
        setNote(message);
        clearTimeout(noteTimer.current);
        noteTimer.current = setTimeout(() => setNote(""), 6000);
      }, []);

      const save = useCallback(async () => {
        setBusy(true);
        setActionError("");
        setNote("");
        try {
          const res = await fetch("/remote/api/config", {
            method: "POST",
            credentials: "same-origin",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(draft),
          });
          if (!res.ok) throw new Error("HTTP " + res.status);
          adopt(await res.json(), true);
          // No fixed message here: the status strip below is derived from the
          // live tunnel state, so it reports progress and success by itself.
        } catch (e) {
          setActionError("保存失败：" + e.message);
        } finally {
          setBusy(false);
        }
      }, [draft, adopt]);

      const rotate = useCallback(async () => {
        setBusy(true);
        setActionError("");
        try {
          const res = await fetch("/remote/api/rotate", { method: "POST", credentials: "same-origin" });
          if (!res.ok) throw new Error("HTTP " + res.status);
          adopt(await res.json(), false);
          flashNote("已换新密钥，之前配对的设备全部失效；远端会在下一次心跳后要求重新配对。");
        } catch (e) {
          setActionError("换密钥失败：" + e.message);
        } finally {
          setBusy(false);
        }
      }, [adopt, flashNote]);

      /**
       * Register every directory that has history but no workspace entry.
       *
       * The GUI sidebar lists workspaces, so a project the registry never
       * learned about is invisible on the phone even though its transcripts
       * are on disk. dsh computes workspace membership from the session
       * `cwd`, so registering the directory is all it takes for the history
       * to show up.
       */
      const sync = useCallback(async () => {
        setBusy(true);
        setActionError("");
        try {
          const res = await fetch("/remote/api/sync", { method: "POST", credentials: "same-origin" });
          if (!res.ok) throw new Error("HTTP " + res.status);
          const data = await res.json();
          adopt(data, false);
          const added = data.synced.added.length;
          const failed = data.synced.failed.length;
          flashNote(failed === 0
            ? `已补上 ${added} 个项目，刷新页面就能看到。`
            : `补上 ${added} 个，${failed} 个失败：${data.synced.failed[0]}`);
        } catch (e) {
          setActionError("同步失败：" + e.message);
        } finally {
          setBusy(false);
        }
      }, [adopt, flashNote]);

      /**
       * Turn the startup sync on or off.
       *
       * Sent through the config endpoint with the rest of the draft, and the
       * host only writes the flag when it is actually a boolean — so a plain
       * save from the form below never clobbers this choice.
       */
      const setAutoSync = useCallback(async (next) => {
        setBusy(true);
        setActionError("");
        try {
          const res = await fetch("/remote/api/config", {
            method: "POST",
            credentials: "same-origin",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(Object.assign({}, draft, { autoSyncProjects: next })),
          });
          if (!res.ok) throw new Error("HTTP " + res.status);
          adopt(await res.json(), false);
          flashNote(next ? "以后启动时会自动补齐新项目。" : "已关闭自动补齐。");
        } catch (e) {
          setActionError("保存失败：" + e.message);
        } finally {
          setBusy(false);
        }
      }, [draft, adopt, flashNote]);

      if (draft === null || state === null) {
        return h("div", { className: "dshr" }, h("style", null, CSS), h("p", null, error === "" ? "加载中…" : error));
      }

      const set = (patch) => setDraft(Object.assign({}, draft, patch));
      const key = state.accessKey;
      const status = state.status ?? {};
      const publicUrl = status.publicUrl;
      const workerUrl = (state.worker ?? {}).url ?? "";
      const linked = status.link === "已连接";
      const tunnelUp = status.tunnel === "up";
      const tunnelFailed = status.tunnel === "失败" || status.tunnel === "端口被拒";
      const pairState = state.pair ?? null;
      const daysLeft = status.daysLeft ?? 0;

      /* Derived from the live status on every render, so it can never get stuck:
         the poll keeps updating status, and this line follows it. */
      const tunnelLine = tunnelUp
        ? h("span", { className: "dshr-ok" }, "✓ 已连接")
        : tunnelFailed
          ? h("span", { className: "dshr-bad" }, "✗ " + (status.error === undefined ? "连接失败" : status.error))
          : h("span", { className: "dshr-wait" }, (status.tunnel === "关闭" || status.tunnel === undefined ? "未启用" : status.tunnel) + "…");

      const pairLine = pairState !== null
        ? h("span", { className: "dshr-bad" },
            pairState.reason === "expired" ? "密钥已过期，要重新配对" : "远端还没有密钥")
        : status.paired === true
          ? h("span", { className: "dshr-ok" }, daysLeft > 0 ? `已配对 · 还剩 ${daysLeft} 天` : "已配对")
          : h("span", { className: "dshr-wait" }, "未配对");

      return h("div", { className: "dshr" },
        h("style", null, CSS),
        h("h3", null, "远程访问"),
        h("p", null, "手机打开的就是 dsh 本身的界面——同一份工作区、同一份聊天记录。这里只管从外网进来的那条路。"),

        /*
         * Pairing, when the edge says it is needed.
         *
         * The prompt opens by itself wherever the GUI happens to be — that is
         * the injected script's job, not this page's. This is the same state
         * written down where someone would look for it, plus a way to open the
         * prompt after dismissing it.
         */
        pairState === null ? null : h("div", { className: "dshr-card dshr-warn-card" },
          h("h3", null, pairState.reason === "expired" ? "公网入口需要重新激活" : "公网入口还没配对"),
          h("p", { className: "dshr-note" },
            "在手机上打开公网地址并登录，页面会显示一个 6 位配对码。填进来，远端立刻恢复访问。"),
          h("div", { className: "dshr-actions" },
            h("button", { type: "button", className: "primary", onClick: () => setManualPair(true), disabled: busy }, "填配对码"),
            h("span", { className: "dshr-note" }, "弹窗错过了也没关系，这里还可以打开")
          )
        ),

        /* ── the way in ───────────────────────────────────────────────────── */
        (function entryCard() {
          const lanEntries = state.lanInterfaces ?? (state.lanUrls ?? []).map((url) => ({ url }));
          const headline = workerUrl !== ""
            ? h(React.Fragment, null,
                Row({ label: "公网", children: h(Pill, { on: linked }, linked ? "已连接" : (status.link ?? "未启动")) }),
                h("code", { className: "dshr-url" }, workerUrl),
                h(Qr, { url: workerUrl, note: "手机相机扫这个。输用户名 dsh 和密码登录一次，之后加进主屏就是一个全屏 app。" })
              )
            : publicUrl
              ? h(React.Fragment, null,
                  Row({ label: "隧道", children: h(Pill, { on: tunnelUp }, tunnelUp ? "已连接" : (status.tunnel ?? "未启动")) }),
                  h("code", { className: "dshr-url" }, publicUrl + "/?k=" + key),
                  h(Qr, { url: publicUrl + "/?k=" + key })
                )
              : h("p", { className: "dshr-note" }, tunnelFailed
                  ? "没有拿到隧道地址：" + (status.error ?? "连接失败")
                  : "还没有公网入口。同一 WiFi 下用下面的局域网地址；要外网访问，在页面底部配置中继。");

          return h("div", { className: "dshr-card" + ((workerUrl !== "" && linked) || (workerUrl === "" && tunnelUp) ? " dshr-ok-card" : "") },
            h("h3", null, "手机入口"),
            headline,
            h("p", { className: "dshr-note" }, "密钥过期时，这台机器会自己弹出配对码输入框，不用回这一页找。"),
            Fold({
              summary: "局域网地址（同一 WiFi 最快）",
              children: lanEntries.length === 0
                ? h("p", { className: "dshr-note" }, "没有检测到局域网地址。")
                : lanEntries.map((entry, index) => h("div", { key: entry.url + index },
                    h("code", { className: "dshr-url" }, entry.url + "/?k=" + key),
                    entry.name === undefined ? null : h("p", { className: "dshr-note" }, "网卡 " + entry.name),
                    // One code, for the first-ranked adapter: a machine with a
                    // VPN lists three addresses and only this one is reachable
                    // from the phone, so three codes would be three guesses.
                    index === 0 ? h(Qr, { url: entry.url + "/?k=" + key }) : null
                  ))
            }),
            // Only worth a fold when the Worker is the headline; otherwise the
            // tunnel address is already the entry above.
            workerUrl === "" ? null : Fold({
              summary: "隧道地址（每次重连都会变）",
              children: publicUrl
                ? h("div", null,
                    h("code", { className: "dshr-url" }, publicUrl + "/?k=" + key),
                    h(Qr, { url: publicUrl + "/?k=" + key })
                  )
                : h("p", { className: "dshr-note" }, tunnelFailed ? "没有拿到隧道地址。" : "尚未建立隧道。")
            })
          );
        })(),

        /* ── the projects the sidebar would hide ──────────────────────────── */
        (function projectsCard() {
          const projects = state.projects ?? { total: 0, registered: [], missing: [], vanished: [] };
          const registered = projects.registered ?? [];
          const missing = projects.missing ?? [];
          const vanished = projects.vanished ?? [];
          const orphans = registered.filter((item) => item.present === false);
          const pending = missing.reduce((sum, item) => sum + item.sessions, 0);
          const trouble = missing.length + vanished.length + orphans.length;
          const healthy = trouble === 0;

          const line = (item, mark, markClass, suffix) =>
            h("div", { className: "dshr-pline", key: item.path },
              h("span", { className: markClass }, mark),
              h("span", { className: "dshr-ptitle" }, item.title),
              h("span", { className: "dshr-note" },
                (item.sessions === undefined ? "" : `${item.sessions} 个会话`) + (suffix ?? ""))
            );

          const rows = [];
          for (const item of registered) {
            rows.push(line(item, item.present === false ? "✕" : "✓",
              item.present === false ? "dshr-bad" : "dshr-ok",
              item.present === false ? "　目录不在了" : undefined));
          }
          for (const item of missing) rows.push(line(item, "＋", "dshr-wait"));
          for (const item of vanished) rows.push(line(item, "—", "dshr-note", "　目录已删除，只剩历史"));

          return h("div", { className: "dshr-card" + (healthy ? " dshr-ok-card" : " dshr-warn-card") },
            h("h3", null, healthy
              ? `项目 · ${registered.length} 个，全部可用`
              : `项目 · ${trouble} 个要注意`),
            h("p", { className: "dshr-note" }, missing.length > 0
              ? `磁盘上有 ${projects.total} 个目录的历史记录，其中 ${missing.length} 个没进 dsh 的工作区列表，打开侧边栏看不到它们，${pending} 个会话也一起看不见：`
              : vanished.length > 0
                ? `磁盘上有历史记录的 ${projects.total} 个目录，其中 ${vanished.length} 个的目录已经被删掉了——会话记录还在，但没有目录可以打开：`
                : orphans.length > 0
                  ? `磁盘上有历史记录的 ${projects.total} 个目录都已有对应的工作区，但下面 ${orphans.length} 个的目录已经不在了。`
                  : `磁盘上有历史记录的 ${projects.total} 个目录，都在 dsh 的侧边栏里。手机上打开就是这个列表。`),
            orphans.length === 0 ? null : h("p", { className: "dshr-err" },
              `${orphans.length} 个工作区的目录已经不在了：${orphans.map((o) => o.title).join("、")}`),
            h("div", { className: "dshr-plist" }, rows),
            h("label", { className: "dshr-toggle" },
              h("input", {
                type: "checkbox",
                checked: state.autoSyncProjects === true,
                disabled: busy,
                onChange: (e) => setAutoSync(e.target.checked),
              }),
              h("span", null, "启动时自动补齐新项目")
            ),
            missing.length === 0 ? null : h("div", { className: "dshr-actions" },
              h("button", { type: "button", className: "primary", onClick: sync, disabled: busy },
                busy ? "处理中…" : `补齐这 ${missing.length} 个项目（${pending} 个会话）`),
              h("span", { className: "dshr-note" }, "写进 dsh 自己的工作区列表，刷新后出现")
            )
          );
        })(),

        /* ── status, and the two things you might have to do about it ─────── */
        h("div", { className: "dshr-card" },
          h("h3", null, "运行状态"),
          Row({ label: "网关", children: h(Pill, { on: status.gateway === "listening" }, status.gateway === "listening" ? "监听中 :" + state.port : (status.gateway ?? "未启动")) }),
          Row({ label: "中继隧道", children: tunnelLine }),
          Row({ label: "配对", children: pairLine }),
          status.error === undefined ? null : h("p", { className: "dshr-err" }, status.error),
          status.linkDetail === undefined ? null : h("p", { className: "dshr-err" }, status.linkDetail),
          h("div", { className: "dshr-actions" },
            h("button", { type: "button", onClick: rotate, disabled: busy }, "换一把密钥"),
            // No Worker, no edge to pair with: offering the prompt there would
            // be a button that can only fail.
            workerUrl === "" ? null : h("button", { type: "button", onClick: () => setManualPair(true), disabled: busy }, "手动填配对码"),
            note === "" ? null : h("span", { className: "dshr-note" }, note)
          ),
          h("p", { className: "dshr-note" }, "换密钥会让所有已配对设备立即失效，远端下一次心跳后就会要求重新配对。"),
          Fold({
            summary: "诊断",
            children: h(React.Fragment, null,
              Row({ label: "访问密钥", children: h("span", { className: "dshr-v" }, key) }),
              (function edgeRows() {
                const edge = state.edge;
                if (workerUrl === "") return h("p", { className: "dshr-note" }, "没有配置 Worker，没有边缘视角可看。");
                if (edge === undefined) return h("p", { className: "dshr-note" }, "正在向边缘确认状态…");
                if (edge.ok !== true) {
                  return h("p", { className: "dshr-note" }, "边缘状态未知：" + (edge.detail ?? "无法访问"));
                }
                const seconds = edge.lastSeen ? Math.max(0, Math.round((Date.now() - edge.lastSeen) / 1000)) : undefined;
                return h(React.Fragment, null,
                  Row({ label: "边缘", children: h(Pill, { on: edge.online === true }, edge.online === true ? "认为在线" : "认为离线") }),
                  h("p", { className: "dshr-note" }, seconds === undefined
                    ? "边缘还没收到过心跳。"
                    : `边缘最后收到心跳：${seconds} 秒前（超过 300 秒即判定离线）`),
                  edge.shell === undefined ? null : h("p", { className: "dshr-note" }, "外壳缓存：" + edge.shell)
                );
              })()
            )
          })
        ),

        /* ── the relay itself: configured once, then out of the way ───────── */
        h("div", { className: "dshr-card" },
          h("h3", null, "中继服务器"),
          h("p", { className: "dshr-note" }, "配一次就够了。下面是当前生效的值，改完点保存即可。"),
          Fold({
            summary: draft.mode === "off"
              ? "未启用（点开配置外网入口）"
              : draft.mode === "ssh" ? "SSH 反向隧道" : "Cloudflare 隧道",
            // Opened by the *stored* mode, not the draft: opening on a dropdown
            // change would collapse the form again mid-edit, because a save is
            // what moves the stored value.
            open: state.relay.mode === "off",
            children: h("div", null,
              h(Field, { label: "方式" },
                h("select", { value: draft.mode, onChange: (e) => set({ mode: e.target.value }) },
                  MODES.map((m) => h("option", { key: m.value, value: m.value }, m.label))
                )
              ),
              draft.mode === "ssh" ? h(React.Fragment, null,
                h("div", { className: "dshr-grid" },
                  h(Field, { label: "服务器地址" },
                    h("input", { value: draft.host, placeholder: "203.0.113.10", onChange: (e) => set({ host: e.target.value }) })
                  ),
                  h(Field, { label: "用户名" },
                    h("input", { value: draft.user, placeholder: "root", onChange: (e) => set({ user: e.target.value }) })
                  )
                ),
                h(Field, { label: "密码（首次用于装公钥，之后自动清掉；留空则用现有密钥）" },
                  h("input", { type: "password", value: draft.password, placeholder: state.relay.password === "" ? "" : "已保存", onChange: (e) => set({ password: e.target.value }) })
                ),
                h("div", { className: "dshr-grid" },
                  h(Field, { label: "SSH 端口" },
                    h("input", { type: "number", value: draft.sshPort, onChange: (e) => set({ sshPort: e.target.value }) })
                  ),
                  h(Field, { label: "服务器上暴露的端口" },
                    h("input", { type: "number", value: draft.remotePort, onChange: (e) => set({ remotePort: e.target.value }) })
                  )
                ),
                h("p", { className: "dshr-note" }, "服务器需要 GatewayPorts clientspecified，并在云平台安全组放行该端口。")
              ) : null,
              h(Field, { label: "Cloudflare Worker 地址" },
                h("input", { value: draft.workerUrl, placeholder: "https://dsh-remote.你的子域.workers.dev", onChange: (e) => set({ workerUrl: e.target.value }) })
              ),
              h(Field, { label: "Worker 注册密钥（留空则不改）" },
                h("input", { type: "password", value: draft.workerRegisterSecret, placeholder: state.worker && state.worker.registerSecret !== "" ? "已保存" : "还没设置", onChange: (e) => set({ workerRegisterSecret: e.target.value }) })
              ),
              h("p", { className: "dshr-note" }, "填了 Worker 之后，隧道一连上就会把当前地址报给它。手机只打开 Worker 那个固定地址，不需要 ?k=。"),
              h("div", { className: "dshr-actions" },
                h("button", { type: "button", className: "primary", onClick: save, disabled: busy }, busy ? "处理中…" : "保存并连接")
              )
            )
          }),
          error === "" ? null : h("p", { className: "dshr-err" }, error)
        ),

        manualPair ? h(PairDialog, {
          reason: pairState === null ? "missing" : pairState.reason,
          onDismiss: () => setManualPair(false),
          onDone: () => {
            setManualPair(false);
            flashNote("配对成功，远端现在可以访问了。");
            load(false);
          },
        }) : null
      );
    }

    /**
     * Make sure the prompt script is in the page.
     *
     * The host also puts a `<script src>` for it in the document it serves; this
     * is the second track. A window can fetch its document before the plugin's
     * HTML tap is registered at boot, and then the document carries no tag at
     * all while this bundle loads perfectly well. The script latches itself on
     * `window`, so whichever arrives first wins and the second is a no-op rather
     * than a second poller.
     */
    function ensurePromptScript() {
      if (typeof document === "undefined" || document === null) return;
      if (document.getElementById("dshr-pair-prompt") !== null) return;
      const script = document.createElement("script");
      script.id = "dshr-pair-prompt";
      script.src = "/remote/pair-prompt.js";
      script.defer = true;
      const parent = document.head ?? document.body;
      parent?.appendChild(script);
    }

    return {
      inject: ["slots"],
      apply(ctx) {
        // Before anything UI-shaped: the prompt must not depend on a slot
        // mounting, which is how the first version of it disappeared.
        ensurePromptScript();
        // One registration: the settings page. The prompt is a script, not a
        // component, for the same reason.
        ctx.slots.inject("settings.section", () => ctx.slots.register(
          { name: "settings.section", id: "dsh-remote", order: 60, label: "远程访问" },
          RemoteAccess
        ));
      },
    };
  },
});
