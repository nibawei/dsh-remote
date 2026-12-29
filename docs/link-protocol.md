# The link protocol

One outbound WebSocket from the gateway to the Worker carries everything: HTTP
requests, the GUI's RPC WebSocket, heartbeats and signalling. Nothing on the
gateway machine accepts an inbound connection.

```
phone ⇄ Worker (session cookie) ⇄ GatewayLink (Durable Object) ⇄ one WSS ⇄ gateway ⇄ dsh on loopback
```

Both ends are specified by this file; the implementations are
`worker/src/link.ts` (object side) and `src/link.mjs` (gateway side).

## Frames

| Kind | Shape |
|---|---|
| text | JSON control message, discriminated by `t` |
| binary | `[u32 requestId][u8 kind][payload]` |

Binary `kind`:

| Value | Meaning |
|---|---|
| 0 | request body (Worker → gateway) |
| 1 | response body (gateway → Worker) |
| 2 | browser WebSocket payload, **binary** (Worker → gateway) |
| 3 | gateway WebSocket payload, **binary** (gateway → Worker) |
| 4 | browser WebSocket payload, **text** (Worker → gateway) |
| 5 | gateway WebSocket payload, **text** (gateway → Worker) |

Text and binary are separate kinds rather than one kind plus a flag, because the
frame type has to survive the relay. dsh's RPC is JSON in **text** frames;
collapsing both into bytes made the browser's socket deliver `Blob`s where the
GUI expected strings. The shell still rendered, but every session and workspace
list came back empty — which reads as a data-sync bug while being purely a
transport one.

Bodies are binary on purpose. The Workers free plan allows 10 ms of CPU per
request, and the GUI bundle is several megabytes — base64 inside JSON would
spend the entire budget on re-encoding. `requestId` is a big-endian `uint32`
allocated by the Worker.

## Control messages

Worker → gateway:

| `t` | Fields | Meaning |
|---|---|---|
| `welcome` | `ts`, `paired`, `daysLeft`, `signals[]` | link accepted; nothing is relayed before this |
| `pong` | `echo`, `ts`, `paired`, `daysLeft`, `signals[]` | heartbeat ack; interaction signals ride here |
| `req` | `id`, `method`, `url`, `headers` | start an HTTP request |
| `reqend` | `id` | request body complete |
| `res` | `id`, `status`, `statusText`, `headers` | response head |
| `resend` | `id` | response body complete |
| `reserr` | `id`, `message` | the gateway could not serve it |
| `cancel` | `id` | stop work; the phone went away |
| `wsopen` | `id`, `url`, `headers`, `accessKey` | open a nested WebSocket |
| `wsclose` | `id` | close the nested socket |

Gateway → Worker:

| `t` | Fields | Meaning |
|---|---|---|
| `hello` | — | announce; the Worker answers `welcome` |
| `ping` | `seq` | heartbeat, immediately on open and every 30 s |
| `pair` | `envelope` | the access key, sealed under the six-digit code |
| `wsopen` | `id` | the nested socket is ready |
| `wsclose` | `id` | the nested socket closed |

## Signals

An instruction from the object to the gateway that is not a request. They ride
`welcome` and `pong` so signalling costs no extra round trip; both carrier
fields are optional, and a gateway must ignore kinds it does not know.

| `kind` | Fields | Meaning |
|---|---|---|
| `pair-required` | `reason`, `expiresAt` | the object holds no key it will accept |

`reason` is `missing` (never paired) or `expired` (the 180-day life ran out);
`expiresAt` is the dead key's old expiry, carried for diagnostics.

The object repeats the instruction on **every** reply while the condition
holds, which is the property that makes it survive a dropped frame, a
hibernation wake-up or a reconnect. The gateway therefore treats it as state,
not as an event: an instruction is recorded with a timestamp of its own, and a
repeated one is not news. Without that, the dialog would reappear every 30
seconds; without re-sending, an expiry that happened while the machine was
offline would never be noticed.

Two cases do mint a **new** instruction, which is what makes the prompt appear
when it is supposed to:

- a connection coming up (`welcome`) against an edge that holds no usable key —
  this is the remote reporting on the link it just accepted, and it is the
  "first connect" case;
- the reason changing (`missing` ↔ `expired`).

`paired`/`daysLeft` on the same reply are the other half of that: the edge's
silence is how the gateway learns the key is fine, including a key that was
paired from another machine. Without them a gateway that had prompted once
would keep believing the key is missing until it reconnected.

The gateway is the side that cannot answer this question alone: `keyExpiresAt`
never leaves the object.

## Prompt rationing

The instruction is issued by the far end, so the gateway rations what it may
open — otherwise the far end would decide how often it interrupts the person at
the machine.

| Rule | Why |
|---|---|
| each instruction is handed out **once** | closing the dialog is final, and a reload is not a way to summon it again |
| at most **2 hand-outs per 10 minutes** | enough to be seen, too few to nag — a flapping link cannot make the dialog blink |
| only a loopback caller may be handed one | the six digits are typed here, not on the phone |
| spending happens on the hand-out, never on the reply | an earlier revision charged every "yes" poll, so two page loads could exhaust the quota before anything was on screen |
| `?peek=1` answers without taking one | a probe must not be the reason nothing appeared |
| an instruction that arrives with no quota left keeps standing | it is shown by the first poll after a slot frees, rather than lost |
| a key the object accepts resets the count | a new cycle does not inherit the old one's arithmetic |

The caller is the script the host **inlines into every document**, not a
component mounted through a slot. That is a decision learned the hard way: the
first version registered the prompt against a frame-wide slot, the slot never
mounted on the machine it shipped to, and the instruction sat in the object with
nobody asking for it — which looks exactly like a signal that never arrived.

## Timing

- **Heartbeat**: the gateway sends `ping` immediately when the socket opens and
  every 30 s after that. The first beat is not courtesy — an expired key must be
  discovered as the link comes up, not one interval later. The Worker replies
  `pong` and piggybacks any signals.
- **Timeout**: five minutes without any message from the gateway means offline.
  Requests then answer `503` instead of hanging.
- The heartbeat is handled in code rather than with
  `state.setWebSocketAutoResponse()`: the object has to observe each beat to
  keep `lastSeen` current need.

## Pairing

The access key never crosses the wire in the clear, and the pairing frame is the
only way a key enters the relay object.

```
page (behind the password) shows a 6-digit code
gateway learns "pair-required" from a beat or the greeting
gateway seals the access key under that code      → {t:"pair", envelope}
object opens it, adopts the key, retires the code → {t:"paired", expiresAt}
gateway clears the instruction; the prompt closes
```

The code is displayed on the phone and typed on the machine, so the prompt can
only be raised where the machine is: the gateway answers the GUI's
`/remote/api/pair-state` with `needed:true` only for loopback callers, and only
once per instruction. The rationing itself is specified under
[Prompt rationing](#prompt-rationing).

| Field | Meaning |
|---|---|
| `envelope.salt` | 16 random bytes, fresh per pairing |
| `envelope.iv` | 12 random bytes, fresh per pairing |
| `envelope.blob` | AES-GCM(accessKey) under PBKDF2-SHA256(code, salt, 100 000) |

`hello` deliberately carries **no** access key. Accepting one there would leave a
second, undocumented door and make the 180-day re-authorisation unenforceable.
When no valid key is held the relay answers `428` with
`{reason:"pair-required"}`, which the Worker turns into the pairing page rather
than handing a bare JSON error to a browser.

Six digits are only ~20 bits, so the code's safety rests entirely on four
properties, all enforced on the object: it is rendered only after the password
login, it expires after ten minutes, it is retired on first success, and five
wrong guesses invalidate it.

Keys are issued for 180 days with no automatic rotation, on purpose: the user
re-pairs, and that is the moment they are forced to re-authorise.

## What is not forwarded

- `set-cookie` on relayed responses. The phone's session belongs to the Worker,
  and the gateway listener mints dsh's own cookie on every upstream request, so
  relaying it would only leak one machine's cookie to another.
- Hop-by-hop headers (`connection`, `upgrade`, `transfer-encoding`, `host`, …).
  The upgrade pair is rebuilt at the near end, because dropping it turns a
  WebSocket handshake into a plain `GET`.
- The Worker's own session cookie, which never leaves the Worker.

## Compression is negotiated off, on purpose

The gateway asks the origin for `accept-encoding: identity` and strips
`content-encoding` from the reply. This is not laziness — it is a correctness
requirement.

`content-encoding` does not survive a round trip through the relay: the object
rebuilds the response around a streamed body, and the header is lost while the
bytes stay compressed. The client then receives gzip labelled
`text/javascript` and every bundle dies with `SyntaxError: Invalid or unexpected
token` at byte 1 — with nothing in the message pointing at encoding.

Measured on one dsh bundle, same URL, same status:

| `accept-encoding` | `content-encoding` | bytes | first bytes |
|---|---|---|---|
| `gzip, deflate, br` | `gzip` | 13,073 | binary |
| `identity` | none | 40,330 | `window.__ModuleLoader__.load({…` |

Cloudflare still compresses the phone-facing hop on its own, which is the leg
where the bytes actually cost something. The loopback hop has nothing to gain.

