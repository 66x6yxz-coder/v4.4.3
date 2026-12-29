# Session 19 — 2026-12-24: the last font decoded (loader embeds the engine); direct run passes with the old e5 → the value-verdict model is dead

## 0. Inputs
- `2760b2b9.ttf` 411,973B — the LAST missing client file (data-URI text)
- user's `node server.js test --direct` log, 19:37 local, v3.4.7, joinMode=instant

## 1. `2760b2b9.ttf` = the wasm-bindgen loader + the engine itself

Decoded (strip `data:application/octet-stream;base64,` + atob) → **308,950B of JS**,
one line, standard wasm-bindgen `--target web` glue with renamed symbols.

- The file **embeds the engine as a base64 literal** (`B="AGFzbQ…"`, 299,232 chars)
  → 224,422B wasm, **byte-identical to `000db29a`** (verified by full compare).
  So the engine is not fetched separately: the loader carries it.
- Tail: `module.exports=async I=>{await A({module_or_path:B}),I.X8B=A.X8B}` —
  the glue's `ID.X8B` is this wrapper class.
- The import object is the generic wasm-bindgen `a` module (58 helpers:
  `Reflect.apply/get/set`, closures, memory views, errors). The game's 44 H0
  callbacks are **not imports** — they are JS objects passed into the wasm
  constructor (`H.Na`), and the wasm calls them back through `Reflect.apply`.
  Everything the engine sends goes through the connection's `D5K`; the loader
  never builds a protocol frame.
- `X8B` = 39 methods over wasm exports (table below). This is the engine API
  the glue drives.

| X8B method | wasm export | role (from the glue) |
|---|---|---|
| `Lf3()` | `H.ra` | ping tick — sends the 47 (called from `bx()` at open, then every 30s) |
| `bEY(rtt)` | `H.ea` | first-ping RTT feed → e5 byte3 |
| `yVO(bytes)` | `H.qa` (via `_a`) | RX — every server frame goes here |
| `nt(name, silent)` | `H.oa` | join (00+name / 01) |
| `w4f(bool)` | `H.pa` | party accept/decline |
| `SPT()` | `H.wa` | engine tick / UI sync |
| `__K()` | `H.da` | post-open init |
| `ia3(x)` | `H.ja` | multibox status feed |
| `khU`, `gVz`, `hxU`, … | `H.la`/`H.ha`/`H.ia` | HUD/UI callbacks |

Boot chain is now fully closed:
`shield → 0463881d (Pixi) + 8JJz0Dr2 (glue) → 2760b2b9 (loader + engine) → X8B → wasm`.
No client file is missing any more.

## 2. The direct run proves the protocol — and kills the e5/value verdict

- The run used the **HEAD build** (old e5): `_connectRttMs` = dial→open =
  336ms, and HEAD's `e5Packet` clamps to the observed band → **byte3 = 0x5c (92)**.
- The real first-ping RTT in that log: connect +336ms → ◀47 +368ms ≈ **30ms**.
  So the e5 claimed 92 while the true RTT was 30 — a 3x error — and the server
  **accepted it**: leaderboard at +2.4s shows `wolfe(1467)`, 0x46
  "Connecting to chat server…" at +3.5s. A healthy spawned session.
- Therefore:
  - **e5's value is not the kill switch.** A 3x-off value passed.
  - **RTT is not the kill switch.** Session 16: DE and HK clients ~300ms apart
    died at the same server-side moment; this run passed with a 10x-off RTT.
  - **The session-18 "value verdict" model is dead.** The same bot values
    (7d 553B, 7e h/p/q/r) that were called "plausible garbage" are accepted
    from the home IP. The server is not cross-checking them.
- 7d 553B vs the capture's 561B is field-length variance (per-identity mx/cv/au),
  not a missing field; it passed.

**The protocol is done. The only variable left is the network path.**

## 3. Where the server is

`213.245.254.51` = **SFR / Numericable, Paris, FR** (AS15557, Île-de-France).
DE exits are 10–20ms away. Geography is not the issue.

## 4. The proxy wall, restated

Live exit check this session (`node tools/ip-quality.js --through`, upgraded to
print ip-api's own `proxy/hosting/mobile` flags):

| exit | city | ISP / ASN | ip-api flags |
|---|---|---|---|
| 95.208.232.201 | Tettnang | Vodafone GmbH AS3209 | proxy:false hosting:false |
| 78.54.80.247 | Berlin | Telefonica DE AS6805 | proxy:false hosting:false |
| 91.63.236.76 | Olpe | Deutsche Telekom AS3320 | proxy:false hosting:false |

All three are consumer-ISP and unflagged by ip-api — yet the proxy path stalled
in session 16 while the home IP passes. On paper the exits are clean. Three
surviving explanations, ranked:

**A. Exit-IP reputation (proxy-pool detection).** The provider's pool is in a
commercial proxy/VPN feed. `play.gota.io` sits behind Cloudflare and serves a
"VPN/Proxy Detected — Turn it off, then retry" block page — the operator runs
proxy/VPN detection somewhere in the stack. ip-api's `proxy` flag is weak;
Cloudflare/IPQS-grade feeds are not.

**B. TCP-stack fingerprint.** The proxy egress terminates TCP with a Linux
stack; the direct run is Windows; the fingerprint claims Win32. Every failure
so far (HK direct, all proxies) had a Linux stack at the server; the one
success had Windows. If gota does passive OS fingerprinting, no SOCKS proxy
can fix it — the egress stack is the provider's.

**C. Shared/rotating exit.** `time-120` sticky sessions rotate exits per
reconnect; an exit is shared with other customers. A dedicated static exit
removes this variable.

Not the issue: RTT, geography, e5, the frame bytes, mouse cadence, d9 (off).

## 5. Decisive tests (from the DE PC, same build)

1. **Same PC through the DE exit**: `node server.js test --proxy 2`.
   Stall → the path is the variable (A/B/C), not the build.
2. **WSL2 direct from the same PC**: `node server.js test --direct` inside
   WSL2 (Linux TCP stack, same home IP). Stall → **B**. Pass → **A/C**.
3. **Browser through the same exit**: open `play.gota.io` with the SOCKS5 exit
   (Proxifier/SwitchyOmega + a local auth forwarder). "VPN/Proxy Detected" →
   the exit is flagged (**A**).
4. **Mobile/4G exit**: the user's hotspot test (carrier CGNAT) joined most
   servers — the most promising commercial class.

## 6. What to do with the answer

- **If A/C (reputation/shared):** prefer **static ISP / mobile** exits over
  rotating residential pools; one bot per exit; sticky session for the whole
  session; DE/FR exits; verify each exit with a real game run, not just ip-api.
  Home IP remains the proven path (session 14: multiple sessions per
  residential IP tolerated).
- **If B (TCP fingerprint):** SOCKS/HTTP proxies cannot help — the egress stack
  is the provider's. Use a **VPN** (Layer 3) with a residential/mobile exit:
  the client's Windows TCP stack is preserved end-to-end. This is the one case
  where "residential VPN" beats "residential proxy". Or accept the
  browser-tunnel path (the real browser's stack).

## 7. Files
- `docs/deob/font-2760b2b9.decoded.js` — beautified loader (314KB)
- `docs/progress-session19.md`
- `tools/ip-quality.js` — now prints ip-api `proxy/hosting/mobile` flags
- `scripts/deob/beautify-loader.js` — the decoder/beautifier used

## 8. Open
- [ ] user: run tests 1–3 above
- [ ] if A: source 2–3 candidate exits (static ISP / mobile), verify each
- [ ] if B: test a residential VPN; if it works, the farm architecture changes
