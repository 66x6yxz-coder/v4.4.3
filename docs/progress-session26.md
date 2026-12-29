# Session 26 — 2026-12-27 — v4.3.0: restart-revive, the REAL botsPerProxy bug (gateway cap), bot names, and the datacenter verdict (live-probed, $0 spent)

## The user's list

1. restarts redo the whole solve+warm for already-warm exits ("cold / warmed /
   burned registry — you have it half implemented") → **fixed, revive flow**.
2. 6 proxies + `botsPerProxy: 2` still showed "max 4 bots" → **root cause found
   and it was NOT the count pin** (see below).
3. ~110s disconnect pattern again → round clock, already fixed in v4.x; the
   pasted 0x47/`0` analysis is correct but irrelevant (details below).
4. new NSL key wired (env `NSL_KEY` > config `nslKey` > bundled default).
5. "does the CF solver accept socks proxies?" → yes (docs regex accepts
   http/https/socks4/socks5); geekproxy still solves via the HTTP port
   (the proven path), any other explicit-scheme line now solves through its
   own URL (v4.3.0 `solveUrlOf`).
6. datacenter proxies (webshare free tier) → **live-probed: dead on arrival**,
   zero NSL spend (details below).
7. bot name config → `botNames` / `botNamesMode` in config.json.
8. "gotta change the README eventually" → rewritten (old one preserved at
   docs/README-history.md).
9. dynamic residential-only pool picking → user does that themselves; NOT built.

## Root cause 1 — restarts re-paid NSL for still-alive clearances

The jar record (`lib/cookies.js`) goes invisible at its `exp` (280 s TTL from
wire time), and the v4.2.0 skip required "warm <45 min AND a still-fresh
cookie". So Ctrl+C → 5 min later → every warm exit fell to the solve path
again even though the clearance (cf_clearance TTLs ~30 min from ISSUE) was
often still alive. v4.3.0:

- `cookies.rawFor()` — read the record even when `exp` passed.
- `boot-warm.js --verify-only` — ONE page GET with the stored (stale)
  clearance; tri-state exit: 0 = ALIVE (200 + camlan), 3 = DEAD (403/503
  challenge), 1 = inconclusive (treated as dead).
- `auto-warm.js` restart-revive: warm <45 min + stale record → verify probe
  (free) → ALIVE: `cookies.reArm(proxy, warmReviveTtlMs=10 min)` + skip the
  solve AND the replay; DEAD: solve. A plain skip no longer extends the
  45-min window (nothing was verified); a revive does (the exit just served
  a CF-cleared page through the exit).
- Warm verdicts sync into `exits.json` (`reg.record(key,'pass',…)`): the hub
  banner + warm-first scheduler now agree with auto-warm (the 11:24 run
  showed "0 warm · 6 cold" seconds after auto-warm said 5 warm — two truths,
  one file now).
- The boot-cost line is now an UPPER BOUND (revive-verified exits drop out).

Cold / warm / burned is ONE story now: `.auto-warm.json` (warm stamps) +
`cookies.json` (clearances) + `exits.json` (verdicts incl. BURNED quarantine)
all persist across restarts.

## Root cause 2 — "max 4 bots": maxPerGateway counted HELD tunnels

The user's own pushed config (github clone) says `"count": null`,
`"botsPerProxy": 2`, `"maxPerGateway": 4` — and NO donors.json exists on
their machine, so the donor pin never fired; `totalWanted()` correctly
computed 6 × 2 = 12. The wall was `_gwActiveCount()`: it counted every bot
CONNECTED through a proxy port, and all 6 lines share rst.geekproxy.net:1080
(+ :8989), so with the cap at 4, bots 5+ queued at the fire-time check
forever (1.5 s re-checks) — "only 4-5 connected", "max 4 bots" in the HUD.

The v4.0.1 evidence was a CONNECT storm ("the 6th+ concurrent dial hung 15s
and died"), not held sockets. v4.3.0 semantics:

- `_gwActiveCount` → counts `state === 'connecting'` only (dials in flight).
- `_gwHeldCount` → established tunnels, advisory: one log line per port at
  ≥6 held ("fine unless connect-fails appear; if they do, that is the
  provider port, not your exit IPs").
- Farm-size transparency log now says where the number came from, and the
  WRONG advice ("set count:null") is fixed — null re-applies the donors.json
  pin; an EXPLICIT count overrides it.

Expected user-visible change: 6 proxies × 2 → 12 bots connected (paced 4
dials in flight per port), held tunnels unlimited, provider-port congestion
still self-cools 90 s.

## Bot names (config.json)

```
"botNames": ["wolfe"]            → every bot wolfe
"botNames": ["wolfe","kito"]     → even split, seeded shuffle (12 → 6/6)
"botNamesMode": "random"         → each bot rolls uniformly
"botNames": []                   → classic random NAME_POOL (default)
"botName": "prefix"              → legacy numbered mode (back-compat)
```

Unit-tested: 12 bots over 2 names → exactly 6/6; random mode spreads; legacy
prefix untouched. `bot.js` already called `botName(id, cfg)` — config flows.

## The ~110s pattern — confirmed round clock (nothing new to fix)

The pasted analysis is right: `47` is the client-initiated ping (every ~30 s,
server echoes in ~23 ms — our bots send it on the same timer,
`handshake.pingIntervalMs`), and the lone text `0` frames every 45 s are the
Firebase RTDB WebSocket keepalive, NOT game-server packets. Neither is a
server-side alive-check. The consistent ~110s death is the round clock
(session 24): rounds are ~300 s on a fixed wall schedule, a join lands at a
consistent phase of the boot timeline → consistent time-to-reset. v4.x
already handles it: on `Resetting Server…` (0x46) the bot re-sends `00+name`
on the SAME socket (~2.6 s gap, verified live 310 s uptime). If a bot ever
fully DISCONNECTS at ~110s instead of blipping and rejoining → that would be
a new signal; send the log.

## The datacenter (webshare) verdict — live-probed, $0 NSL, $0 geekproxy

Two webshare free-tier IPs, plain curls through their socks5:

| probe | 198.46.161.42:5092 (US) | 45.38.107.97:6014 (UK) |
| --- | --- | --- |
| ip-api class | `proxy:true, hosting:true` (HostPapa AS36352) | `proxy:true, hosting:true` (Heart Internet) |
| accounts.gota.io servers API | literal **"VPN Detected"** block page | literal **"VPN Detected"** block page |
| gota.io/camlan/ | HTTP 403 (challenge) | — |

So gota's own origin refuses datacenter exits at the HTTP layer — before
CF, before the WS, before any join could happen. The v4.2.2 class gate
would have refused the NSL spend anyway (`hosting:true` → class-rejected,
$0). Webshare "premium DC" would be the same class; only their ISP-style
products could pass, and those are not the free tier. No join test needed;
the 18 remaining solves are untouched.

## NSL

- New key wired: `NSL_KEY` env > `config.json "nslKey"` > bundled default.
- Balance on the new key: **$0.018 ≈ 18 solves** (`GET /balance`, 200).
- 402 now decodes in the log ("balance used up — top up… nothing charged").
- SOCKS: the API accepts http/https/socks4/socks5 URLs; geekproxy keeps
  solving through :8989 (proven), any other explicit-scheme line (webshare
  socks5 included) solves through its own URL. Bare `host:port` lines stay
  manual — refuse to bill $0.001 on a scheme guess.

## geekproxy budget

Zero bytes spent this session (all live probes went through webshare +
direct). Plan is at 67% of 1 GB; the class gate + revive flow are the two
features that keep future spend down (no solves on bad classes, no re-solves
on live clearances).

## Verification

- `node --check` clean: manager.js, fp.js, cookies.js, auto-warm.js,
  boot-warm.js, nsl-solve.mjs, server.js.
- `node server.js demo` regression PASS: farm-size transparency line, 7A→7c
  both bots, spawn → "alive — 0x02 world stream started", forced cell death →
  respawn rejoin, zero error/undefined/NaN lines.
- botName unit test PASS (6/6 split, random spread, legacy).
- auto-warm dry-run (`--only 999`) PASS: pool table, no traffic, exit 0.
- NSL /balance 200 on the new key.

## Release — v4.3.0 (zip mirrors the v4.2.2 layout)

lib/ (cookies.js rawFor+reArm, manager.js gateway semantics, fp.js names),
tools/ (auto-warm.js revive+sync+socks5, boot-warm.js --verify-only,
ip-quality.js exports), scripts/ (nsl-solve.mjs key precedence + 402 hint),
server.js (--class-off forwarded), userscript unchanged, config.json
(botNames/botNamesMode/nslKey + botsPerProxy 2), README.md REWRITTEN
(old README → docs/README-history.md), clean exits.json/cookies.json
shipped (no sandbox burns inherited), package.json 4.3.0.
