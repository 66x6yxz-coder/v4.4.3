# gota-bots — protocol v347 farm (v4.4.3)

A mouse-following bot farm for **gota.io** built on the current 7A/7B/e2/7d/7e
handshake (bit-exact against four live captures), per-proxy impersonated TLS,
and a browser userscript as the controller. One hub process, any number of
proxied bots, your own browser is the only thing on your home IP.

## QUICKSTART (the whole practical flow)

1. Put your sticky-residential proxy lines in `proxies.txt` (one per line,
   `http://user:pass@gateway:port`). 5–10 lines is the sweet spot; each line
   = one exit IP = up to 2 bots.
2. `node server.js`  — that is ALL. It checks the NSL balance, skips exits
   that are already warm (<45 min, free restart), class-gates business/
   proxy-flagged exits (no money spent), solves + boot-warms the rest
   (~$0.001 and ~55 KB per exit), then starts the hub.
3. Open the game in your normal browser with the userscript installed and
   join a server (Underworld/Sedulous/Storm). The bots follow you there
   automatically. Or go headless: `node server.js --url wss://<host:port>`.
4. Bots stay in through the ~5-minute rounds: the same-socket rejoin handles
   the round boundary, and a confirmed-but-swallowed join (round-reset
   window) redials itself within 10 s instead of ghosting (v4.4.3 fix).

Extra proxy lines: `proxies-pool2-full.txt` holds the full 100-line pool —
paste any subset into `proxies.txt`. Watch the account's concurrent sticky
session cap (see v4.4.3 notes below).

```
node server.js          # hub: auto-warm every exit → bots connect as spectators
                         # in-game panel: SPAWN to go live · E = split · R = feed
node server.js --url wss://<host:port> --count 6   # headless: farm a chosen server, no browser
node server.js cookies  # cf_clearance jar report · node server.js exits: exit health
```

## v4.4.3 — practical-run hardening (the 2026-12-29 session, live on Underworld)

The whole fix set was reverse-engineered from a live 2-bot Underworld soak
(12 restarts, 29-40 real players, full ~309 s rounds survived repeatedly):

- **Zombie guard** (the "shows 1-3 connected but nothing in game" bug,
  reproduced live): a join that lands in a round-reset window is
  7c-CONFIRMED but the server never starts the world stream; the old no-world
  safety only armed after a first 0x02, so the bot sat `authed` for minutes.
  Now: 10 s after 7c with no world stream → teardown → manager redial.
  Per-dial re-arm included (the reused-Bot flag-reset trap).
- **Limbo ladder**: `no-world-after-confirm` respawns at 90 → 150 → 210 → 240 s
  (own counter — `failStreak` is reset by the pass verdict). Underworld's
  reset window + post-stall ghost window are re-armed by EVERY fast retry:
  2-3 s redials kept bots held for 6+ min; one dial after ~2 min of silence
  spawned in 48 ms.
- **Limbo exit rotation**: 2nd consecutive limbo on one exit → next exit, no
  strike (broke the degraded-exit death spiral where 'clean' never rotated).
- **Identity rotation** (armed, threshold 5): a machine identity that has
  been limbo-hammering is server-remembered (a never-seen identity spawned
  instantly through the same pool while hammered ones stayed held). After 5
  consecutive limbos (~15 min — above the longest observed inter-round lobby)
  the bot swaps to a fresh crypto-random machine; the ladder restarts.
- **Degraded exits deprioritized**: a page-403 warm records a strike →
  registry `degraded` → LAST pick (an exit handed out as "warm" killed
  sessions ~15 s in all night). A skip is not a verification: skipped-fresh
  no longer clears the strike.
- **Honest in-game metric**: the same-socket rejoin is NOT re-challenged on
  the current build; socket-level `_7cSeenEver` now feeds `inWorld()` —
  rejoined bots read in-game=true while actually streaming.
- **Console spam killed**: the NSL wire step printed the ENTIRE cookie jar
  (150+ lines per exit on a big pool). Now one summary line;
  `node server.js cookies` prints the full jar on demand.
- **Honest cookie expiry**: wired expSeconds parse the line's own
  `-time-NNNN` (was flat 280 s), capped at the jar's 30-min TTL.
- **What a round looks like now**: join mid-round → play to the ~309 s
  boundary → reset window holds the rejoin → guard + ladder land the bot in
  the next round (~1-3 min of breath). Underworld also runs IRREGULAR
  inter-round lobbies (boundary gaps observed 309 s → 583 s → 524 s → 940 s);
  during a lobby every join is held — the ladder keeps probing politely and
  the bots land when the round actually starts.
- **Sticky-session reality check**: `time-1440` does NOT pin an exit for 24 h
  if the account hits its concurrent-session cap ("Max sessions count limit
  reached") — evicted sids come back on a DIFFERENT exit IP and the old
  cf_clearance no longer matches. The boot revive-check catches this (failed
  revive → re-solve through the new exit, observed live: 88.65.214.35 →
  77.22.207.70). Keep dead lines out of proxies.txt to free session slots.

## v4.3.3 — real servers work (the 2026-12-28 session)

- **VERIFIED ON POPULATED SERVERS**: Underworld (33 players) — 6/6 bots
  in-game simultaneously, 5/6 survived a full ~312s round through the reset;
  Sedulous (49 players) — joins confirmed, full-round survivor; Storm (16
  players) — B0 survived **three consecutive 300.03s rounds**, reconnect +
  7c-confirm in ~4.5s after each boundary, B1 ~8 min with same-socket
  respawns. Zero 1008/1013 kicks across ~35 min of warm-dial testing.
- **The challenge gate is the cf_clearance, not the IP class alone.** Bare
  dials (no clearance, `--no-warm`): 1/16 confirmed on Underworld, 24/30
  refused on Bolt. Warm dials (clearance on the WS upgrade): **14/18
  confirmed** on Underworld, ~78%+. The earlier "bare connections work"
  finding only held for a few lucky dials — at wave scale the edge refuses
  them. `--no-warm` stays a debug affordance; the default flow (auto-warm,
  $0.001/exit, ~40 KB lean boot, gota.io domains only) is the reliable path.
- **Real-server round resets close the socket (1006/1000) or stall the
  stream at exactly 300.03s (Storm, measured twice)** — round boundaries are
  a per-server wall clock (~5 min on Ultra/Mega split modes). The reset
  sequence differs from Bolt: same-socket rejoins after a reset are NOT
  ACKed there (Bolt ACKs them) — the fallback full reconnect works and
  reconfirms in seconds. All of this is auto-handled.
- **Round-reset deaths no longer burn the exit pool.** The rejoin paths
  zero `spawnedAt` before the rejoin verdict fires, so a bot that lived a
  full 300s round looked 0ms-dead to the exit registry → every reset cost
  each exit a strike → the whole pool burned after ~15 min (the Sedulous
  run burned 6/6). v4.3.3 preserves the life length (`lastLifeMs`): a
  >10s life is a PASS no matter how the rejoin ends. Verified: after three
  Storm round resets the exit stayed WARM, 0/3 strikes.
- **Honest in-game count.** The panel's "alive" number counted ghosted
  sessions too (the "shows 3 connected but nothing in-game" lie). New
  `ingame` = spawned AND 7c-confirmed AND world frames <3s old — shown as
  `in-game N` in the panel and in `GET /status`.
- **donors.json: NOT required for real servers** (surprise). Bots in
  synthetic identities survived full rounds on Underworld/Storm — the
  feared 1008 identity sweep did not appear. Donors remain an optional
  scale-out feature (more bots per exit wearing real machine identities);
  harvest with `tools/warm.js --fresh-profile` if 1008s ever appear.

## How it works (the short version)

- **The wall is exit-IP class, not the handshake.** The game server completes
  auth for anyone, then checks the source IP's class at join time. Clean
  residential/mobile exits stream instantly; business-carrier / hosting /
  proxy-flagged exits get their join silently dropped and the IP blocklisted
  (proven by a live A/B, `docs/progress-session25.md`).
- **NSL solves the Cloudflare Turnstile** for an exit (`scripts/nsl-solve.mjs`,
  ~$0.001/solve, billed on success — failures and 429s are free), the
  clearance is wired into a per-exit cookie jar (`lib/cookies.js`), and
  `tools/boot-warm.js` replays a browser-shaped boot through the exit —
  that's what earns the warm mark. **v4.3.1 lean mode** (on by default)
  drops the JS/CSS asset fetches (~40 KB/exit instead of ~150 KB): the
  Dec-26 evidence says the join rides on the clearance + the exit's class,
  not on the asset traffic (n23w6/y7/w9 replayed no page-200 and no assets
  in the v4.2.0 run, then played full healthy rounds the next morning).
- **The warm ritual, exactly** (what a boot-warm replays through an exit):
  1. `GET https://gota.io/camlan/` with the NSL clearance + the solver's
     exact UA (also proves the clearance is live for this exit IP),
  2. up to 3 JS/CSS assets the page references (`--assets N` / `--full`;
     skipped entirely in lean mode),
  3. `GET https://accounts.gota.io/api/v2/utilities/servers`,
  4. an unauthenticated Firebase RTDB config socket (~2 KB),
  5. later, the game dial carries `cf_clearance` on the WS upgrade.
  What actually gates the join: the cf_clearance minted THROUGH the exit
  (IP+UA-bound), the exit's IP class (residential/mobile), and a matching
  TLS profile. The asset replay is belt-and-suspenders.
- **auto-warm** (`tools/auto-warm.js`) does all of that for every
  `proxies.txt` line automatically on `node server.js`, skips exits warmed
  <45 min ago, **v4.3.0: revives instead of re-paying** — a warm exit
  whose cookie record hit its TTL gets ONE free page GET; if the stored
  clearance still opens the page, the record is re-armed and the boot costs
  $0 — and **v4.3.1: solves in parallel**. NSL's rate limit is per-KEY CPM
  with no concurrency cap (a 429 costs nothing and is retried), so phase 1
  runs `warmSolveConcurrency` lanes (default 4 — a 50-exit pool takes ~5
  min instead of 30+). Warm verdicts sync into `exits.json`, so the hub
  banner, the warm-first scheduler and auto-warm all tell the same story.
- **Rounds are a fixed wall clock per server — length varies by mode.** The
  "~110 s death" mystery was time-from-join-to-next-reset, not a kick and
  not a missing keepalive (the bot pings `47` at open and every 25 s;
  `docs/progress-session24.md`). **Correction 2026-12-28 (session 29): Bolt
  `:1503` Self-Feed rounds are SCHEDULED at ~5 minutes** — the `44 01`
  packet at reset carries the next round's end as a unix-ms double, decoded
  302.59 s in the 19:11 browser capture; our own reset-verify-e2.log shows
  consecutive boundaries 300 s apart (08:31:41.6 → ~08:36:41). Session 28's
  "~108–115 s rounds" note was a misreading of the same 300 s clock (B0's
  marker at +232 s = spawned 68 s after a boundary). Lifetimes cluster
  ("~110 s") when a wave of bots joins at the same phase and dies together
  at the next boundary. A reset arrives in one of three shapes, all
  observed live: (1) the `0x46`/0xF0 marker →
  same-socket `00+name` rejoin (~600 ms, $0), (2) the world stream just
  resumes (the bot re-alives on its own), (3) a silent stall → v4.3.2
  tries the free same-socket rejoin first and falls back to a fresh dial
  only if the session is really dead (~5 s guard). Sessions that stall
  silently are genuinely over (the room was torn down) — the redial that
  follows is expected traffic, not a bug.
- **v4.3.2: warm-only dialing + dial claims** (both defaults, both proven
  live 2026-12-27). *Warm-only*: when the registry knows WARM exits, bots
  never dial cold ones — a cold dial through a business/hosting exit is
  ~100% join-dropped and burns exit traffic + registry strikes for
  nothing; bots beyond warm capacity HOLD (they dial the moment a slot
  frees or an exit warms up). `--dial-any` restores cold-probe discovery.
  *Claims*: the initial wave used to hand out all bot slots in one
  synchronous tick before any bot existed, so the per-IP cap never bit and
  15 of 18 bots piled onto ONE warm exit — the server enforces ~2 sessions
  per exit IP, so the excess got stonewalled and the farm burned its own
  best exit (15 strikes). Slots are now claimed at pick time and released
  when the dial goes live: 4 warm exits × 2 = exactly 8 dials, the rest
  held — verified live.
- **v4.3.2: `--url wss://host:port`** — headless farm target. Normally the
  farm waits for the userscript to report your game server; with `--url` it
  dials immediately (same path), so a browserless box can run the whole
  warm → join → hold → reset cycle, or you can pin the farm to a server
  without opening the game.

## Setup

1. `npm install` once (Node 18+; curl-impersonate is downloaded per-platform
   automatically).
2. Put one sticky-session proxy line per exit in `proxies.txt`
   (`socks5://user:pass@host:port` or `http://…`; `#` comments fine).
3. Check the class of every line BEFORE spending solve money:

   ```
   node tools/ip-quality.js --through    # keep "plausible residential"/mobile rows
   ```

4. `node server.js` — auto-warm runs first (see its log: it prints the solve
   cost estimate BEFORE spending, and skips bad-class exits for free).
5. Install `userscript/gota-bots.user.js` (Tampermonkey), open gota.io, join a
   game. The panel shows `bots alive/total`; SPAWN puts them on the board.

## config.json — the keys that matter

| key | default | meaning |
| --- | --- | --- |
| `botsPerProxy` | `2` | live-bot slots per exit IP. Farm size = pool × this (unless `count` pins it). |
| `count` | `null` | pin an explicit farm size. `null` = pool decides; a donors.json default (donors × botsPerDonor) applies when present. The boot log always says which one won. |
| `botNames` | `[]` | `[]` = classic random names. `["wolfe"]` = every bot wolfe. `["a","b"]` = even split (12 bots → 6/6). |
| `botNamesMode` | `"split"` | `"split"` = balanced deal, `"random"` = each bot rolls uniformly. |
| `nslKey` | `""` | NSL solver key override. Priority: `NSL_KEY` env > this > bundled default. Top up at nslsolver.com; check with `node scripts/nsl-solve.mjs --balance`. |
| `nslKeys` | `[]` | extra NSL keys (signup-credit accounts). Tried in rotation: env > `nslKey` > `nslKeys[]` > bundled default; an out-of-credit (402) or invalid key is skipped and the same exit is retried on the next key. |
| `warmSolveConcurrency` | `4` | parallel geo+NSL-solve+wire lanes. NSL's limit is per-KEY CPM (no concurrency cap; 429 = free retry), so raise it for big pools — 50 exits ≈ 5 min. `--solve-concurrency N` per run. |
| `warmAtOnce` | `6` | parallel boot-warm lanes (was hardcoded 3). `--at-once N` per run. |
| `warmLean` | `true` | skip the JS/CSS asset fetches in the warm replay (~40 KB/exit instead of ~150 KB). `--lean` / `--no-lean` per run. |
| `autoWarm` | `true` | run the warm orchestration on boot (`--no-warm` / `--warm-only` per run). |
| `maxPerGateway` | `4` | **in-flight dials** per proxy port (v4.3.0 semantics). Established tunnels no longer count — a 6-exit pool on one port can hold 12 connected bots, paced 4 dials at a time. |
| `warmReviveTtlMs` | `600000` | how long a verified-alive clearance is trusted after a revive probe (10 min; each boot re-verifies). |
| `joinMode` | `"hold"` | bots connect as spectators; the panel/slider decides who goes live. |
| `perIpJoinGapMs` | `3000` | min gap between two dials from the same exit IP (the server rate-limits). |
| `dialWarmOnly` | `true` | v4.3.2: bots only dial registry-warm exits while any exist; extra bots HOLD instead of probing cold/bad-class exits (traffic + strikes saved). `--dial-any` per run disables. |

## Operations

```
node server.js                  # hub (auto-warm → bots → userscript panel)
node server.js --no-warm        # skip warming (everything warm already)
node server.js --warm-only      # warm the pool and exit (pre-pay a session)
node server.js --url wss://213-245-254-51-ip.gota.io:1503   # headless target: farm dials it with no userscript
node server.js --dial-any       # let bots probe cold exits too (off by default)
node server.js exits             # exit health: warm/cold/degraded/burned
node server.js exits --reset all # revive burned exits after a rest
node server.js cookies           # cf_clearance jar report
node server.js test --proxy 0    # one verbose bot on exit 0
node tools/auto-warm.js --force  # re-warm everything, ignore the 45-min window
node tools/auto-warm.js --class-off  # spend even on hosting/business exits
node tools/auto-warm.js --lean   # force lean replays this run (config: warmLean)
node tools/auto-warm.js --solve-concurrency 8  # more parallel solve lanes
node scripts/nsl-solve.mjs --balance   # credit left on every configured key (free)
node tools/ip-quality.js --through   # exit-IP class census through the pool
```

## Troubleshooting

| symptom | meaning / fix |
| --- | --- |
| `class-rejected` in the warm log | the exit is business/hosting/proxy-flagged — joins from it get silently dropped. No money spent; replace the line or wait for the sticky rotation. |
| `VPN Detected` page in boot-warm | gota's origin blocks that exit class at the HTTP layer. Datacenter proxies (webshare etc.) hit this — tested live 2026-12-27, two IPs, both blocked. Don't spend solves on them. |
| bot dies at a consistent ~110 s | the server's round clock — length varies by mode (~5 min scheduled on Bolt `:1503`; the `44 01` packet carries the next end as a unix-ms double, measured 302.59 s). Bots launched in a wave die together at the next boundary, so lifetimes cluster at the wave phase. Expected: same-socket rejoin in ~600 ms, the stream resumes on its own, or (silent stall) a ~5 s same-socket attempt then a fresh dial. If it fully disconnects instead, send the log. |
| `holding N bot(s) for now` at boot | not an error: fewer warm exits than farm size. The held bots dial as soon as a slot frees. Add/warm more exits, or `--dial-any` to let them probe cold ones. |
| `1008 Invalid session` | machine-identity sweep. Harvest a donor (one browser join per profile) or run fewer bots than donor capacity. |
| `1006 / no 7A challenge` | exit IP is blocklisted or cooling (the "stonewall"). Rest it: `node server.js exits --reset <key>` after ~30 min. |
| `solve FAILED (not charged)` / `402` | NSL balance empty — top up, set `nslKey`, or add fresh signup keys to `nslKeys[]` (rotation picks them up automatically). |
| `429 rate limit` in a solve log | NSL's per-key CPM bucket emptied for a minute — that request was free; the solver backed off 5/10/20s and retried. Lower `warmSolveConcurrency` if it repeats. |
| connect-fails piling on one port | provider gateway congestion, not your exits. The port cools itself 90 s; spread lines across both ports or lower `maxPerGateway`. |

## Docs

Full session journals (every discovery, live A/B, and protocol note) live in
`docs/progress-session*.md`; the pre-v4.3 README is preserved at
`docs/README-history.md`.
