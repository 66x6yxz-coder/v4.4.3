# Session 14 — 2026-12-22 — the wall is IP class; tunnel unhung; public-scene research

## 1. The v3.4.5-tls evening log, read end to end (Pasted Content_1797883706788)

### The direct run (21:01:38) — second full success, n=2

- connect +244ms → world +317ms → ◀7c +626ms → `leaderboard: mnzz.(1172)` +1324ms
  → **`leaderboard: wolfe(1173), mnzz.(1172)` +2377ms (bot ON the board)**
  → 0x46 "Connecting to chat server…" +3441ms / "Connected to chat server!" +9577ms
  → world every ~50ms past **+10868ms** until ^C. No stall, no kick.
- Matches the 20:42:59 run from session 13 (wolfe(1167) on the board, 8s+).
  **The home residential IP spawns the bot, reproducibly.**

### The four proxy runs — identical protocol, identical death

All four: full handshake incl. 7B/e2/7d/e5/7e/68, **◀7c received**, world
started, bot NEVER appeared on the leaderboard, then:

- proxy 1 45.38.107.97 (chrome119, rtt 539ms): last data +1637ms → stalled @+8147ms
- proxy 6 104.164.49.38 (chrome131, rtt 2373ms): last data +3393ms → stalled @+9968ms
- proxy 8 104.239.107.47 (chrome123, rtt 1729ms): **1008 "You were kicked.
  Invalid session. Please disable any scripts or extensions and refresh
  (CTRL+F5)" @+3262ms** — 673ms AFTER the ◀7c
- proxy 5 64.137.10.153 (edge101, rtt 396ms, **German exit**): ◀7c +739ms,
  last data +1488ms (leaderboard showed only mnzz.) → stalled @+8248ms

**"No 7c after 7e" (the session-13 leading theory) is dead**: 7c arrives on
every exit. The kill is post-7c — the session/identity validator. Variables
varied across the four fails: geo (US + DE), TLS build (119/123/131/edge101),
rtt (396-2373ms), auth speed. None correlated. Only the exit IP did.

### The ASN table (ip-api, 2026-12-22)

| Exit | Advertised | Actual |
|---|---|---|
| 45.38.107.97 | "ISP" | EGIHosting / Heart Internet (AS20738/AS18779) — hosting |
| 104.164.49.38 | "ISP" | EGIHosting AS18779 — datacenter |
| 104.239.107.47 | "ISP" | Web2Objects LLC / Fastplanet LTD AS62874 — proxy hosting |
| 64.137.10.153 | "German ISP" | **Datacamp Limited AS212238 (CDN77)** — CDN/hosting |
| 145.79.185.132 (older) | "ISP" | 1&1 Versatel AS8881 — German BUSINESS carrier |

None are residential. The proxy-5 run kills the pure "GeoIP↔tz mismatch"
theory: a German exit with a German identity claim still ghosted. IP-class
detection (hosting/proxy-list ASN, or per-IP reputation on shared pools) is
the surviving explanation; both are fixed only by different IPs, not by code.

## 2. Public-scene research (user request: "check the gota bots repos")

- **NelFeast/Gota.io-Bots-2024 — this IS "NELBots"** (Aug 2024, 19 commits,
  README updated Apr 8 2025 with "NO LONGER WORKS!!!!"; issue #1 "not workin",
  Dec 14 2024).
  - Architecture: Node server (src/server.js, ws on :8087) + Tampermonkey
    userscript (18.7KB) — the same userscript+hub shape as ours.
  - **Proxies: optional, default = proxyscrape.com free HTTP list**
    (config: `proxy.scrape: true, protocol: 'http'`); socks4/5 supported but
    unused by default. botsAmount 500(!).
  - Game connection: plain Node `ws`, `rejectUnauthorized: false`, hardcoded
    headers (Origin https://gota.io, UA Chrome/127, permessage-deflate),
    `fetch('https://gota.io/web/')` first, then on open: **legacy version
    frame `255 6 "Gota Web 3.6.4"`**, ping every 30s, spawn every 3s, mouse
    every 50ms. **Zero anticheat handling: no 7A answer, no 7d, no 7e.**
  - onmessage only handles opcodes 2 (world) and 40 (invite).
  - ⇒ NELBots worked in a world where the server accepted a bare legacy
    login. It died when the 7A-challenge anticheat landed (between Aug and
    Dec 2024) and was never updated.
- **OP-Developers/Gota.io-Bots** (SizRex, 2020): Node + userscript + proxy.txt
  **HTTP proxies from webshare.io (datacenter), 50-60 entries**. Plain ws era.
- **"Gota.io Multibox | Bots/Tab"** (greasyfork): tab-based multibox — real
    browser tabs, all from ONE IP. Existence of a working tab-multibox scene
    supports "multiple sessions per residential IP are tolerated".
- Answer to "http vs socks": no difference server-side (both are dumb TCP
  tunnels; the server sees identical bytes). NELBots defaulted to HTTP for
  convenience; our SOCKS5 runs completed the handshake fine — transport type
  was never the wall.
- **Conclusion: there is no working public gota bot today.** The layer that
  killed the public scene (the 7A crypto) is the layer WE already pass
  bit-exact; we are one wall further than anyone public: IP class.

## 3. CTRL+F5 clue (user question)

Real players get "Invalid session" + CTRL+F5 advice when their cached
client.js/wasm is from an older build — the e2/version-proof material no
longer matches what the server expects; a hard refresh re-fetches the
current build (fresh keys). For US: the live self-tests (browser 7B == our
solve7B, browser e2 == our e2Digest, browser 7e reproduced from its 7A)
prove we are always current-build — so OUR "Invalid session" (proxy 8) is
not staleness; it's the same generic anti-tamper string the server shows
when the post-7c validator rejects the session (IP class). And no cookies
are involved anywhere in the WS upgrade (verified in the captures).

## 4. Bugs found and fixed in v3.4.6

### Tunnel hang (two bugs, one story — the 21:02:54 run)

Sequence in the log: gate releases at 21:02:55.561 ("connecting 1 bot(s) … via
BROWSER TUNNEL") exactly as the page switches game servers; the new page's
userscript connects at 21:02:57.066. The bot's `tn-open` was sent to the
dying page (or dropped — `tunnelSend` silently discarded messages when
`scriptSock` wasn't OPEN), the new page never saw it, and `TunnelSocket` had
**no open-timeout** → the bot waited in CONNECTING forever with **zero [B0]
logs** (tunnel dials also weren't logged).

Fixes:
1. `server.js`: tunnel messages queue when no live page (cap 512, logged on
   `tn-open`) and flush on the next "userscript connected".
2. `lib/tunnel.js`: 12s open-timeout → `tunnel-open-timeout` close →
   manager respawn loop retries onto a live page.
3. `lib/bot.js`: tunnel dials now log `dialing … via browser tunnel (tn-open #N)`.
4. `server.js`: page disconnect now logs how many tunnel sockets it closed.

### Run-mode flags

`node server.js --direct --count N` — empties the proxy pool + pins farm
size (run mode had no --direct; only test mode did).

### New tool

`tools/ip-quality.js` — country/ISP/ASN per exit (proxies.txt + config.json
or explicit IPs), with hosting/business-carrier heuristics + the evidence
table in the header comment.

## 5. Next experiments (priority order)

1. `node server.js --direct --count 3` on the home IP — find the per-IP
   session cap; that number is the farm size on the proven-good path.
2. `node server.js test --tunnel` (now actually debuggable) — then
   multi-bot tunnel.
3. If more IPs are ever needed: mobile/4G or true residential ONLY, verified
   with `tools/ip-quality.js` before paying. Geo-matched identities per
   proxy are a follow-up once a clean IP class exists (pointless on hosting
   ranges — they die regardless).
