# Session 10 — 2026-12-21: per-proxy TLS impersonation, and the wall was exactly where we thought

## TL;DR

The 1.1s/300ms "Invalid session" wall was **TLS-layer classification of the
ClientHello**, exactly as theorized. Fixed with a new transport that dials
through **curl-impersonate** (real-Chrome ClientHello per proxy) and speaks
WebSocket with the battle-tested **ws** library over that TLS pipe.
Live-verified end-to-end through the user's proxies:

- **10/10 live proxies: 7A challenge received, full auth passed (7B/e2/7d/e5/7e),
  sessions survived 30+ seconds as spectators** (killed only by what looks like
  a never-spawned spectator timeout — the SPAWN flow's window).
- Before the fix, the same 10 proxies AND this sandbox's own DC IP all got the
  identical kick ~300ms after the 7e → the verdict was transport-classification,
  not IP reputation at that stage.

## What was built (v3.4.1)

### New transport: `transport: "utls"` (the new default in config.json)

Per-bot chain: `ws lib ⇄ curl TLS pipe (libcurl-impersonate) ⇄ proxy (socks5h/http) ⇄ game`

- **`lib/tls-pipe.js`** — THE transport. curl dials `https://host:port` with
  `CONNECT_ONLY=1`: the full HTTPS-mode ClientHello of the impersonated browser
  build (ALPN `h2,http/1.1`, full real-Chrome cipher list, verified against
  tls.peet.ws). Then a Node `Duplex` wraps the connection (`curl_easy_send` /
  `curl_easy_recv` via our own koffi FFI on the same libcurl-impersonate
  library), and an `http.Agent` hands it to the `ws` library, which speaks the
  WebSocket protocol over it: same upgrade headers, permessage-deflate,
  close-code semantics as v3.4.0's direct transport.
- **`lib/tls-profiles.js`** — the per-proxy identity table: 11 Chromium-family
  targets (chrome116…chrome145, edge101), each with the matching Windows
  Chromium UA. Assignment = stable hash of `host:port` (survives restarts, like
  identities.json). Two-layer consistency by construction:
  TLS profile ↔ WS header UA ↔ 7d Chromium constants (pf=Win32, wg=Brave,
  css=webkit; the 7d `ua` field is the 65-char prefix identical across Chrome
  majors — the major only appears in the WS upgrade header, where we send the
  profile's).
- **`lib/tls-transport.js`** — curl's native WS mode (CONNECT_ONLY=2). KEPT as a
  diagnostic only — this is the mode whose ClientHello got everyone kicked
  (see below). `tools/tls-echo.js --client` still uses it for A/B tests.
- **`lib/bot.js`** — utls dial path (`_dialUTLS`): pipe connect → `ws` over the
  pipe agent. Two flow fixes found live (both affect old transports too):
  1. the 7e now fires ~80-150ms after the 7d in hold mode UNCONDITIONALLY (the
     real client does this — both captures +153ms/+151ms; waiting for the
     spectate stream dead-locks on servers that never start it → registration
     timeout → kick);
  2. the 7A is now answered in 'observing' state too (some servers start the
     spectate world stream BEFORE the 7A).
- **`lib/manager.js`** — boots the per-proxy TLS identity table into the log,
  wires profile UA into each bot, `--target` pin for single-bot tests.
- **`server.js`** — `test` cmd: `--proxy i` now indexes the FULL pool
  (config.json + proxies.txt), `--target=chrome131` pins the TLS profile.

### New tools

- **`tools/tls-check.js`** — per-proxy TLS verification: dials tls.peet.ws
  through each proxy with that proxy's assigned identity and prints exit IP +
  the JA3/JA4 the network actually saw (+ gota server list through the exit).
- **`tools/tls-echo.js`** — local TLS+WS echo server that parses every
  ClientHello (JA3/JA4/ALPN/SNI) before the handshake, completes the WS
  upgrade, echoes frames. `--client` connects with every profile; use it to
  verify the whole transport without touching the game.
- **`tools/pipe-selftest.js`** — the same for the pipe transport (curl TLS +
  ws-lib over it).
- **`tools/proxy-test.js`** — THE field test: every proxy in the pool dials the
  real game server (connect-only hold), full handshake, per-proxy verdict
  table (transport kind / 101 / 7A / auth / lived / died code).

### Debug logging (the "did both layers use the same identity" check)

Every dial logs one line, e.g.:
```
[B5 +1105ms] TLS edge101 (Chrome/101 ClientHello, full cipher set) via socks5 64.137.10.153:5803 — WS UA Chrome/101 · 7d pf=Win32 wg=v:Brave css=webkit — TLS↔APP identity consistent ✓
```
Boot prints the full table:
```
[pool] TLS identities (libcurl-impersonate, stable per proxy):
  [0] 145.79.185.132:5432 → chrome119
  ...
```
And `tools/tls-check.js` proves the network-observable JA3/JA4 per proxy.

## The experiments that nailed it (2026-12-21, server 213-245-254-51-ip.gota.io:1503)

| run | transport | result |
|---|---|---|
| 1 | curl WS mode (CONNECT_ONLY=2), deflate on | 9/10 proxies: 7A → full auth → **1002 kick ~300ms after 7e** |
| 2 | curl WS mode, deflate off | same kick (deflate ruled out) |
| 3 | same, from the sandbox's own DC IP | **identical 1002-after-7e** → not IP-rep at that stage |
| 4 | **pipe** (HTTPS-mode ClientHello + ws-lib) | **7A → full auth → NO kick, 30s+ alive, 10/10 proxies** |

Decisive detail: curl's WS mode ClientHello differs from a real browser's —
ALPN `http/1.1` only (real Chrome always offers `h2,http/1.1`) — see
`tools/tls-echo.js` output. The pipe mode ClientHello is byte-wise the same
family as peet-verified real Chrome (JA4 `t13d1516h2_8daaf6152771_*`).

Also ruled out during the runs:
- `cf_clearance` / hub token: the golden-paste upgrade carries NO Cookie
  header at all — the game server needs neither; the Firebase hub only serves
  the server list. The old direct-from-home flow passed auth without them.
- the challenge dice: still correct (crypto selftest 29/29; the 7A structure
  is unchanged and the dice are challenge-derived per connection).

## Open items

1. **~30s spectator timeout** — every hold-mode session (no SPAWN) was kicked
   at 30406-30739ms, extremely uniform. Looks like "spectators must spawn".
   The farm flow spawns within that window, but verify a SPAWNED bot lives
   past 60s from a clean setup.
2. **Home-IP baseline still needed** — run `node server.js test --hold` at
   home with v3.4.1. If it also passes (expected), the transport is done and
   any remaining no-7A refusals (instant-mode joins got no challenge late in
   the session after we'd burned the IPs with ~35 dials) are rate/rep flags
   from testing volume, not the transport.
3. **198.23.243.226:6361 is dead** (no TCP) — replace or drop it.
4. If the server ever updates its client build (version was 3.9.2 on Dec 19),
   the 7d build constants (ti {l:131,c:38535}, ua/pg strings) may need a
   re-capture via the wasm probe userscript.

## How to run

```
npm install               # adds impers (koffi build script must run — approve if npm asks)
node server.js            # farm: transport utls, 11 proxies.txt entries, 1 bot/IP
node tools/tls-check.js   # verify each proxy's TLS identity + exit IP first
node tools/proxy-test.js --url wss://<server>/ --hold-sec 25   # full end-to-end test
node server.js test --hold --proxy 3 --url wss://<server>/     # one proxy, connect-only
node server.js test --hold --target=chrome131 --url wss://<server>/  # pin the TLS profile
```

Bare `host:port:user:pass` lines in proxies.txt = protocol auto (socks5 → http),
same as v3.4.0. `handshake.wsDeflate:false` A/B knob kept.
