# dsh-remote · Cloudflare Worker

The public address for a `dsh-remote` gateway, and the relay the gateway dials
into.

## Why this exists

Two problems, one answer.

A cloudflared **quick** tunnel is handed a random `*.trycloudflare.com` hostname
on every reconnect, and that hostname is not a secret — it lands in
certificate-transparency logs the moment the certificate is issued. So it can be
neither bookmarked nor used as an authentication boundary.

This Worker replaces the tunnel outright. Nothing on the home machine accepts an
inbound connection any more; the gateway opens **one outbound WebSocket** and the
Worker relays phone traffic down it.

```
phone ⇄ Worker (signed session cookie) ⇄ GatewayLink (Durable Object) ⇄ one WSS ⇄ gateway ⇄ dsh on loopback
```

The two sides never reach each other directly. `GatewayLink` is the only path
between them, and it is the only construct that can hold the gateway's socket
across requests — a plain Worker invocation cannot, which is why a Durable Object
is not optional here.

## Two gates

| | Enforced by | Stops |
|---|---|---|
| Username + password | this Worker | anyone holding the address without credentials |
| Access key | the gateway itself | anyone reaching the relayed stream directly |

The Worker attaches the access key (`x-dsh-remote-key`) to every relayed request.
It is not redundant: it is what keeps the relayed stream useless to anything but
the intended gateway.

## Cost shape (Workers Free plan)

The free plan is the binding constraint, and it drove three decisions:

| Free limit | This design |
|---|---|
| DO duration **13,000 GB-s/day** | Both socket kinds use the **hibernation API**. A resident object would cost ~11,059 GB-s/day — 85% of the budget. Hibernating costs ~2 GB-s/day. |
| DO requests 100,000/day | One heartbeat per 30 s (WebSocket messages bill 20:1) ≈ 144/day. |
| Rows written 100,000/day | `lastSeen` is held in memory and persisted every 120 s ≈ 720/day. |
| Worker CPU 10 ms/request | Bodies travel as **binary frames**, never base64-in-JSON. The GUI bundle is several megabytes; re-encoding it would blow the budget on its own. |

There is **no KV namespace**. The session is an HMAC-signed cookie verified with
no storage read, and "is the machine online?" is answered by whether the object
currently holds a socket — so the request path performs zero storage operations.

SQLite-backed Durable Objects are mandatory: the free plan cannot create or
access key-value-backed ones, hence `new_sqlite_classes` in `wrangler.jsonc`.

## Timing

- The gateway sends a heartbeat every **30 s**. The reply carries any
  interaction signals, so signalling costs no extra request.
- **Five minutes** of silence means offline; relayed requests answer `503`
  rather than hanging.

## Routes

| Route | Auth | Purpose |
|---|---|---|
| `GET /__health` | — | liveness |
| `GET /__link?k=…` | register secret | the gateway's outbound WebSocket |
| `GET /__status` | `Bearer REGISTER_SECRET` | `{online, lastSeen, paired, daysLeft}` |
| `POST /__login` | — | verifies the password, sets the signed cookie |
| `GET /__pair` | session | the six-digit pairing code, re-rendered on demand |
| `GET /status` | session | the human status page (`?format=json` answers the same facts as JSON) |
| `POST /__logout` | session | clears it |
| everything else | session | shell from the edge cache, data relayed to the gateway |

`/__link` is authenticated *before* the upgrade is accepted. An unauthenticated
socket must never be able to claim the gateway slot and start receiving relayed
traffic.

Only shell bytes are cached. A relayed `200` is stored for a year *unless the
gateway marked it uncacheable* (`cache-control: no-store`/`no-cache`), which is
what the plugin sends for every live reading — `/remote/api/status` (the status
ball on a phone) and `/remote/healthz` among them. Without that check the edge
would answer "the link is up" with whatever it saw at the start of the shell
version, which is the one answer that must never be stale.

The protocol is specified in [`../docs/link-protocol.md`](../docs/link-protocol.md).

## The status page

`/status` is the screen that still works when the app does not. The shell cannot
render without a live gateway, so an offline machine answers the waiting page and
an unpaired one answers the pairing screen — both say *something* is wrong without
saying *what*. This page says what: link state, last heartbeat, access-key state
and days left, the shell version the edge is serving, the edge location, and the
address you reached it on.

Two properties make it useful rather than decorative:

- **It never contacts the gateway.** One in-memory read of the relay object and
  one read of the cached shell version, so the reading is truthful precisely when
  the machine is down. Nothing secret is rendered — no access key, no register
  secret, no password digest.
- **It keeps itself current.** A 10-second poll repaints the live fields, and the
  poll stops while the tab is hidden. Absolute times are rendered on the phone
  (its timezone), relative ones on the server (timezone-free), so a skewed phone
  clock cannot turn "4 分钟前" into a lie.

Like everything else it sits behind the password session, and it re-checks itself
without a page reload: the state line, heartbeat age, key state and shell version
all update in place.

`GET /status?format=json` — or any request with `accept: application/json` —
returns the same facts as JSON for a script. `/__status` is unchanged: that is the
machine endpoint the gateway and scripts use, authenticated by `REGISTER_SECRET`,
and it is a different contract on purpose.

## Pairing, and why a password is not enough

The password decides **who may look at this Worker**. Pairing decides **whether
the Worker may reach the machine at all** — a separate secret, held only by the
gateway, that a browser never learns.

The page shows six digits to anyone who has passed the password; the gateway
seals its access key under them and pushes it over the already-authenticated
control link. The relay adopts a key **only** from that frame, never from the
link handshake — which is what makes the 180-day re-authorisation enforced
rather than advisory.

Six digits are roughly 20 bits, so the code is deliberately fragile: ten
minutes, single use, five attempts, and rendered only after login. It is a
one-time handover, not a standing credential. When no valid key is held the
relay answers `428`, and the Worker renders the pairing page instead of handing
a bare JSON error to a browser.

## Deploy

```sh
cd worker
npx wrangler deploy --secrets-file .secrets.production
```

If you touched the inline stylesheet (`src/theme.ts`), regenerate the plugin's copy
first — the two are byte-identical and `node test/theme.mjs` fails when they drift:

```sh
node scripts/sync-theme.mjs
```

Tests that run without a network: `node test/theme.mjs` and `node test/status.mjs`.

`.secrets.production` is gitignored and holds `PASSWORD_SHA512` and
`REGISTER_SECRET`; see `.dev.vars.example`. `wrangler.jsonc` declares both as
required, so a deploy that would ship a Worker nobody can log in to fails up
front instead of at the first login.

## Generating the password digest

```sh
node -e "const c=require('crypto');console.log(c.createHash('sha512').update(process.argv[1]).digest('hex'))" 'your-password'
```

The Worker hashes the submitted password with WebCrypto `SHA-512` and compares
the hex in constant time, so only the digest is ever stored.

## Local development

```sh
cp .dev.vars.example .dev.vars   # then fill it in; .dev.vars is gitignored
npx wrangler dev
```

## Verifying a deployment

```sh
node test/smoke.mjs https://dsh.example.com <register-secret>
```

This asserts the gate is shut and `/__link` refuses strangers — the properties
that must hold before the address is safe to hand out. It retries, because the
edge is genuinely flaky from some networks.
