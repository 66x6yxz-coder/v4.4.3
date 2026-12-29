# Gota.io Bots — 2026 rewrite (v3.3)

Mouse-following bots for gota.io with the **current** (7A/7B/e2/7d/7e/e5/d9)
WebSocket login handshake, authenticated proxy support, and the classic
userscript + local-hub architecture. The crypto chain is **bit-exact
verified against FOUR live captures** — including the 2026-12-16 18:33
PLAY capture (healthy session) that showed what a surviving client does
that the bots didn't: the **d9 post-spawn frame** and the **pre-auth mouse
stream** (see "What the server checks").

**v3.4.6 — THE WALL IS IP CLASS (home IP spawns twice, all hosting exits ghost) + tunnel unhang + --direct farm mode** (2026-12-22):

- **Reproducible first-class success, n=2:** the 2026-12-21 21:01:38
  `test --direct` run SPAWNED (`leaderboard: wolfe(1173), mnzz.(1172)` at
  +2377ms), streamed world every ~50ms past +10868ms until YOU hit ^C, got
  the chat system messages (0x46), no stall, no kick — same as the 20:42:59
  run before it. The 68-on-timer fix is confirmed live.
- **The same evening, all four proxy runs died identically** (7c received,
  world started, bot never appeared on the leaderboard, then silent cut or
  explicit `1008 Invalid session … CTRL+F5` at +3262ms on proxy 8):
  `45.38.107.97` (EGIHosting/Heart Internet — hosting), `104.164.49.38`
  (EGIHosting AS18779 — datacenter), `104.239.107.47` (Web2Objects/Fastplanet
  — proxy hosting), `64.137.10.153` (**sold as the "German ISP" — actually
  Datacamp Limited AS212238, the CDN77 company**). Geo (DE IP + DE tz),
  TLS build (119/123/131/edge101), rtt (396ms ≈ direct's 244ms) and timing
  were all varied — none mattered. **Only the IP class did.**
- **Research: every public gota bot is dead too.** NelFeast/Gota.io-Bots-2024
  ("NELBots", Aug 2024): Node + userscript, **zero proxies by default**
  (proxyscrape HTTP list optional), hardcoded `Gota Web 3.6.4` legacy
  version frame, **no 7A/7B/7d/7e handling at all**, plain Node TLS —
  README says "NO LONGER WORKS!!!!" (Apr 2025), issue "not workin" Dec 2024.
  OP-Developers/Gota.io-Bots (2020, SizRex): HTTP webshare datacenter
  proxies, plain ws. **The anticheat landed ~late 2024 and killed the whole
  public scene; this bot is already past the layer that killed them** (our
  live self-tests prove 7B/e2/7e bit-exact on the current build; we even get
  7c on datacenter exits).
- **Tunnel mode unhung (two bugs):** (1) `tn-open` was silently DROPPED when
  the userscript page wasn't connected — the 21:02:55 run released the hold
  exactly as the page switched servers; the new page connected 1.5s later and
  the bot waited in CONNECTING forever with zero logs. Tunnel messages now
  queue and flush on the next "userscript connected". (2) `TunnelSocket` now
  dies loudly after 12s without a browser answer (`tunnel-open-timeout`) so
  the respawn loop retries onto a live page. Tunnel dials are logged like
  every other transport.
- **Run-mode flags:** `node server.js --direct --count 4` — empties the proxy
  pool and pins the farm size; every bot dials from your real IP (staggered,
  3s per exit IP). This is the **proven-good path today**. Find the per-IP
  session cap empirically (2 sessions/IP were fine in both direct runs —
  browser + bot; multibox-tab players exist, so try 3-4).
- **New tool `tools/ip-quality.js`** with **TWO modes**: direct (what it
  always did — country/ISP/ASN for every host in proxies.txt / config.json /
  CLI IPs, hosting + business-carrier flags) and **`--through`** for
  GATEWAY providers (one host, one PORT per exit — the 2026-12-22 provider
  shape): dials THROUGH each entry and reports what the **EXIT** IP is.
  The gateway's own ASN is meaningless there (Softoria LLC hosting for
  74.81.81.81 while port 10000 exits **VNPT Corp AS45899, Hanoi — consumer
  carrier, the first plausible-residential exit of the whole project**).
  `curl:97` (= CURLE_PROXY, the proxy stage itself rejecting you) now
  decodes in the log as the auth/protocol hint it always was — it is what a
  credential-less `host:port` line against an auth-required gateway looks
  like.
- **The 23:13 twist — DESTINATION-PORT filtering (the real curl:97 killer):**
  the same gateway GRANTS CONNECT to 80/443/8080 and closes it for 22 and
  **every gota game port (1501-1508)** — proven against a neutral host
  (portquiz.net:1503 also killed). Not WebSocket (SOCKS is protocol-blind),
  not the game IP, not the creds. A perfect residential exit behind a
  port-filtering gateway is useless for the game — so `ip-quality.js` gained
  `--game host:port` as a pre-flight: GRANTED/BLOCKED per proxy line before
  you burn a single test run on a new provider.
- Not changed on purpose: the crypto (bit-exact, live-verified), the
  identity system, e5 (`byte3` is clamped 32..92 exactly like the live
  samples — it was identical across today's pass AND fails, exonerated).

**v3.4.5 — FIRST LIFE (the direct bot PLAYED) + 68-on-timer + respawn fix** (2026-12-21):

- **The breakthrough is already in your v3.4.4 log.** The 20:42:59
  `test --direct` run: `alive` +390ms → `◀7c` +848ms → world streaming
  +941ms → **`leaderboard: wolfe(1167), monkii(1166)` at +2444ms — the bot
  was ON THE LEADERBOARD, outgrowing monkii** → your split (`0xCB toward
  7480,-6517`) and feed (`0xD7/0xD8`) worked → world still streaming at
  +8044ms when you hit ^C. It never stalled. The v3.4.4 7A-guard fix is
  PROVEN live; the whole protocol brain works.
- **The remaining wall is the IP layer, now cleanly isolated**: same binary,
  same identity, same server — DIRECT (residential) lives, datacenter proxies
  get the full handshake + `◀7c` and then the world stream is cut ~1.5s after
  join (proxy 0 at 05:45, proxy 5 at 20:46). Auth accepts us on EVERY exit
  now; datacenter exits are cut post-auth by reputation. Proxies burned
  minutes earlier (1/2/3 at 20:44) don't even get a 7A — the known ghost
  window; space `test --proxy N` runs ~60s apart.
- **68 client-stat now fires ~50-100ms after the 7e on a timer, BEFORE any
  7c** (captures: +39/+50/+99/+117ms; Play4 even has 68 before 7c at
  +199/+284ms). v3.4.4 waited for the 7c — a potential deadlock. The 7e
  delay is a single [140,165]ms after the 7d (captures: +151/+153/+154/+160).
- **`_challengeAnswered` is reset per dial** — CRITICAL respawn fix (the
  manager reuses the Bot object; v3.4.4's second dial ignored its 7A).
- Typos like `--proxy0` (no space) now warn instead of silently running the
  whole farm.
- Crypto is now golden-verified on EVERY captured server (`tools/golden-verify-wslogger.cjs`):
  Dec-17 captures match the old key, the Dec-21 capture matches the new
  `30bc43fb…` key, 7B/7d/dice match on all — only the key rotates between
  builds. `npm test` 29/29, offline demo 2/2 SESSION VALID with 68-before-7c.

**v3.4.4 — the 7.5s-stall root cause fix** (2026-12-21/23):

- **THE BUG (read straight off your 23:44 test log):** on this build the 0x02
  world stream can start BEFORE the 7A challenge (instant join: world at
  +1287ms, 7A at +1425ms). v3.4.3's `_onChallenge` guard only answered while
  `challenge/authed/observing` — a bot whose world had already begun (state
  `spawned`) **silently ignored the challenge**: no 7B/e2/7d/7e/68 ever went
  out (your log shows `alive — world stream started` but NO `▶7B` line, no
  `◀7c`), the server ghosted the unregistered session ~1s later (last world
  frame +2286ms), and the 6.5s watchdog reported it as `world stream
  stalled` at +7.5–8.8s. Hold bots were unaffected (`observing` was in the
  guard) — exactly why `test --hold` sessions lived while every instant bot
  died at ~7.5s on ANY IP, direct included. The challenge is now answered
  **in any state** (idempotent by flag, not by state).
- **7e was also trapped:** the post-7d 7e scheduling only ran in hold/auth
  modes. A world stream that starts before the challenge never re-runs
  `_onAlive`, so instant bots never sent the 7e either. It now fires ~150ms
  after the 7d in every mode (matches the live captures; the `_7eSent` flag
  keeps the normal ordering single-shot).
- **userscript 2.9.3 — the live self-test never goes silent again.** The ✅/⚠
  verdicts only printed when the hub SAW the browser's 7A live — in your runs
  the browser joined before the hub started (its 7A landed ~100ms before the
  hub began listening) or only same-socket-respawned (no new 7A at all). The
  userscript now caches the browser's last 7A + its own 7B/e2 answers and
  replays them on every hub (re)connect — update the userscript in Tampermonkey
  and the verdicts print at hub startup. Join again (menu → play) to arm a
  FRESH self-test.
- **pre-auth refusals respect the ~50s ghost window on pinned exits**
  (`test --proxy N` / `--direct`): challenge-timeout / no-challenge respawns
  now wait out `silentKickCooldownMs` (50s) instead of re-dialing at
  +5.8/+8.4/+13.1s into the remembered-session window — the 23:44 run burned
  four dials that way and deepened proxy [3]'s flag.
- Everything from v3.4.3 (new e2 key `30bc43fb…` extracted from wasm
  `000db29a`; old key kept as `_LEGACY` so the selftest vectors still pass) is
  unchanged. **Retest:** `node server.js test --direct` with the browser on
  the same server (the retro-armed self-test should print `✅ e2`); expect
  `◀7A → ▶7B+e2 → ▶7d → ▶7e → ◀7c → ▶68` and the world stream KEEPING past
  +8s for the first time.

**v3.4.3 — e2 key rotation fix + silent-kill cooldown** (2026-12-21/22):
gota.io redeployed the game client between 12-17 and 12-20 (wasm
`000db96e` → `000db29a`) and rotated the embedded 128-byte e2 version-proof
key. With the stale key every session passed 7B/7d/7e, spawned, streamed
world ~1s, then was silently cut (`stalled` at +7.5s — direct AND proxy;
your live self-test line flagged it: `⚠ browser e2 "5986c477…" != our
"4fe8a4d2…"`). v3.4.3 ships the extracted key for the new build (proven by
layout: identical 272-byte key→alphabet→records→SHA-K span in both wasms;
the old key extracts byte-exact with the same rule), keeps the old key as
`CAMLAN_KEY_HEX_LEGACY` so the selftest vectors still prove the pipeline,
waits ≥50s (`silentKickCooldownMs`) before respawning after a silent kill
(re-dials at +2..12s were ghosted; +57s recovered), and the ⚠ self-test
line now prints the browser's raw 7A so any future rotation is a one-line
fix.

**v3.4.0 — connect-only flow + IP pacing** (built off the 2026-12-17 09:53
run post-mortem):

- **`joinMode: "hold"` is the new default.** Bots now CONNECT ONLY: full
  crypto handshake (7A→7B/e2/7d/e5→7e→7c→68) — then they sit as spectators,
  exactly like a real client waiting at the menu. The **SPAWN button /
  slider joins them later, gradually** (`spawnStaggerMs`, default 800–1600ms
  apart — spawning a whole farm in one tick is its own herd tell).
- **per-IP join pacing** (`perIpJoinGapMs`, default 3000ms): the 09:53 log
  showed the 1013 "Connection temporarily unavailable" refusals are a
  per-IP **rate limit** — every proxy whose 2nd bot dialed <~300ms after
  the 1st was refused, every pair ≥1.1s apart got in. Same-IP dials are
  now spaced automatically.
- **proxies.txt** — drop proxies of ANY kind next to config.json
  (socks5/socks4/socks4a/http/https/bare host:port, with or without
  auth). The 9 in config.json stay "ours" (filled first, 2 bots each);
  txt entries are the overflow + rotation pool and never raise the bot
  count.
- **smarter rotation**: burned IPs escalate their cooldown (60/120s → 2×
  → 4× … capped 15min); a refusal wave (≥3 pre-auth refusals / 10s)
  pauses ALL new dials 30s — the 09:53 rotation retries ate instant
  refusals on fresh IPs because the edge was already hot.
- **1 identity per donor** (`botsPerDonor: 1`, was 2): in `--clone` runs a
  captured machine now backs exactly ONE bot. (Note: without `--clone`,
  every bot already had its own unique synthetic identity — the 09:53
  run was NOT an identity-sharing run.)
- hold-mode fix: a spectate stream starting with 0xF0 directly now
  completes the login (7e) instead of hanging in 'authed'.

**v3.3.6** — same-socket cell autorespawn (death = TX 00+name again, no
reconnect: live-captured rejoin flow), SPAWN/DESPAWN buttons that actually
respond (silent early-return fixed + click feedback + z-index max), identity
DONOR LIBRARY (every browser that joins through the hub becomes a machine
identity --clone bots borrow, 2 tabs per donor), proxy hygiene (rotate +
cooldown on pre-auth refusals, slot-aware picking for the 2-per-IP cap,
15s floor after 1013s). See docs/progress-session7.md.

- Bots follow your mouse (your own `0x10` packets are relayed to every bot)
- `E` = split bots once, hold `R` = feed bots (keys avoid G/T/W; change in
  `userscript/gota-bots.user.js`)
- **9 premium proxies are pre-filled** (2 bots each → 18 bots; add more via
  `proxies.txt` — any protocol), SOCKS5 first, HTTP CONNECT fallback, both
  with auth
- Bots connect **staggered** (one by one, 1–2.5s apart globally, ≥3s per
  exit IP) — never a burst
- **Connect-first-spawn-later is now the DEFAULT**: bots join as
  spectators, pass the crypto, and wait; you spawn them on demand with the
  HUD slider / SPAWN button — gradually
- Works on both gota.io builds: **camlan** (gota.io) and **std**
  (play.gota.io) — auto-detected from the URL your browser reports
- Split uses `0xCB` directional; feed = `0xD7` hold / `0xD8` release —
  exactly what the live client sends

### The v3.4.0 flow (why connect-only)

```
node server.js          → bots connect one by one, pass the crypto, SPECTATE
                           (watch the hub log: “connecting 18 bot(s) …
                           CONNECT-ONLY”)
SPAWN button / slider ↑  → bots join the game one by one (0.8–1.6s apart)
slider ↓ (e.g. 5 → 3)   → the 2 excess bots despawn back to SPECTATE —
                           they do NOT disconnect (sockets stay open, ready
                           to respawn instantly), staggered 0.3–0.8s apart
DESPAWN button          → everyone back to spectate (sockets stay)
```

This is also the cleanest experiment ladder for the 2026-12-17 ~1.1s
"Invalid session" kick: if hold-mode bots get kicked while *spectating*,
the flag is IP/session-level; if they hold and only die on *spawn*, the
spawn path is the problem. One run, one variable.

### config.json — the knobs that matter (v3.4.0)

| knob | default | what it does |
| --- | --- | --- |
| `joinMode` | `"hold"` | `hold` = connect-only (spectate) + spawn on demand; `instant` = the old spawn-at-connect flow |
| `count` | `null` | bot count; `null` = main proxies × `botsPerProxy` (extras never raise it) |
| `botsPerProxy` | `2` | bots per exit IP (server caps ~2) |
| `connectStaggerMs` | `[1000, 2500]` | global one-by-one connect stagger |
| `perIpJoinGapMs` | `3000` | minimum gap between two dials on the SAME exit IP (the 1013 rate limit) |
| `spawnStaggerMs` | `[800, 1600]` | SPAWN button / slider-up stagger |
| `despawnStaggerMs` | `[300, 800]` | slider-down / DESPAWN stagger |
| `proxiesFile` | `"proxies.txt"` | the any-protocol extra pool |
| `refusalWaveThreshold/WindowMs/PauseMs` | `3 / 10000 / 30000` | ≥N pre-auth refusals within the window → hold ALL new dials for the pause |
| `botsPerDonor` | `1` | one captured machine identity backs exactly one `--clone` bot |
| `respawnDelayMs` | `[1000, 3000]` | base respawn backoff (grows exponentially on fail streaks) |

```
 you (browser, gota.io open)                    your machine
┌─────────────────────────────┐          ┌──────────────────────────────┐
│ userscript (Tampermonkey)    │          │ node server.js  (the hub)   │
│  REALM-BRIDGED WS HOOK:     │          │  ws://127.0.0.1:5000        │
│  the game builds its WS in  ├──────────▶│   ├─ BotManager             │
│  a hidden iframe realm — we │  JSON    │   │   └─ 18 x Bot           │
│  patch that realm's WS      │  over WS │   │       ├─ f0 05 + 47     │
│  constructor + send +       │  or HTTP │   │       ├─ 7A→7B solver   │
│  toString (stealth) BEFORE  │          │   │       ├─ e2 digest      │
│  the client captures them   │          │   │       ├─ 7d fp blob    │
│  your 0x10 mouse packets ───┼──────────▶│   │       └─ 00 + name     │
│  E / R keybinds ───────────┼──────────▶│   └─ each bot dials the game│
└─────────────────────────────┘          │      server through your    │
        game server URL reported        │      proxies (socks5/http)  │
                                         └──────────────────────────────┘
```

## Why the old userscripts' WS hook stopped working — and how this one works

The current camlan client never uses the page's `window.WebSocket`. At boot it
creates a hidden `<iframe>`, appends it, and pulls a **pristine WebSocket
constructor from the iframe's realm** — precisely so userscripts that patch
`window.WebSocket` / `WebSocket.prototype.send` never see the game traffic.
(It also runs `[native code]` toString integrity checks on everything it
captures from that realm, with `debugger;` traps.)

The v2 userscript bridges the realms:

1. runs at `document-start`, installs a shared **native-source registry**
   (WeakMap) + spoofing `Function.prototype.toString` in the page realm;
2. wraps `Element.prototype.append/appendChild/…` — when the game appends its
   hidden iframe, we **synchronously patch that iframe realm before the very
   next game statement runs**: the realm's `Function.prototype.toString`
   first, then the realm's `WebSocket` **constructor** (URL capture) and
   `WebSocket.prototype.send` (frame capture) — all reporting their original
   native source, so the client's own integrity checks keep passing;
3. backstops: a `contentWindow` getter hook (catches ANY read, e.g. after
   `innerHTML` insertion), a MutationObserver, and a 1s recursive iframe
   scanner.

The constructor wrapper uses `Reflect.construct(RealWS, args, new.target)`
so the client's `class … extends C` subclassing and `instanceof` stay intact.
This is the technique proven working against the live site (your
gota-ws-hook analysis) — the page loads normally with it.

## What the server actually checks (the 2026-12-16 capture, fully decoded)

The 2026-12-16 spectate capture was the breakthrough: its full 558B 7d
plaintext decrypted cleanly and revealed **two server-verifiable fields the
old bot never sent** — almost certainly the 1008 "Invalid session" kick:

1. **`"salt"` inside the 7d JSON == `t3` of the 7A challenge** (as a signed
   i32: `0xBCCD0CA2` → `-1127412574`). It binds the fingerprint to the
   current session's challenge. Our old blob had no salt at all — an obvious
   replay to any server that checks.
2. **The 7e string's `s` field == `base36(FNV-1a(mx))`** where `mx` is the
   machine-hash string inside the 7d we just sent (verified on two different
   client builds: camlan → `11N9FYF`, std → `6BA007`). The old bot never
   sent a 7e at all.

## The 1008 "Invalid session" mystery — SOLVED (v3.3.4, 2026-12-17)

Every replay/clone experiment kept dying ~28ms after the 7e, even a
byte-exact, current-session clone with the browser fully out. Decrypting
all three browser 7d/7A pairs in `caps.jsonl` settled it — compare the
joins:

| field | join 1 | join 2 | join 3 |
|---|---|---|---|
| mx / s / vp / scr / cv / au / ft / hc / dm / dq / ti / salt | identical | identical | identical |
| 7e h / p / q / r | `HAVQSB…` | `Z72ZKA…` | `1KKV7CC…` |
| 7d b2 | `VERDQF.0` | `WLGRRJ.0` | `1RWY4EF.0` |
| 7d checksumRef | `67` | `6M` | `2R` |

**The machine identity is stable forever, but the session dice
(t/pRaw/qRaw/rRaw/B → h, p, q, r, b2, checksumRef) are re-rolled FRESH ON
EVERY JOIN.** The server cannot verify them (the dice are client-secret —
only their FNV commitments are on the wire), so the only check it can run
is a **single-use registry**: a connection presenting an h/p/q/r set that
another connection already burned gets the 1008 "Invalid session …
disable any scripts or extensions and refresh (CTRL+F5)" — the message
literally tells you to re-roll your (stale, replayed) session token.

That was every failure we ever recorded: the byte-exact replay replayed
burned tokens; `--replay7e` spliced burned tokens in; the verbatim-7e clone
resent the browser's just-burned tokens (even with the browser gone); and
the v3.3.3 generator's 180s dice TTL made respawns reuse their own tokens.

**v3.3.4 fixes:** dice roll fresh on every connection by default
(`sevenESessionMs: 0`; the TTL cache is an opt-in A/B diagnostic);
`--clone` is now an **identity donor** — the browser's machine fields
(mx/fp/ti/dq/salt) verbatim, plus OUR fresh dice re-deriving
b2/checksumRef/h/p/q/r from the browser's `s`. The bot is then
fingerprint-wise a second tab of your machine: same machine identity,
fresh session token — exactly what a real multi-tab client does.
`node tools/check-7e.js` asserts all of this (donor machine fields
verbatim, dice never replayed, b2 tie to fresh dice).


Also learned from that capture and now replayed by the bots:

- the real client sends **7B and e2 on the same tick**, the 7d ~10ms later
  (the old bot waited 50–200ms — past the ack);
- **e5** (10B) goes out ~1ms after the IN 47 auth-ack;
- **7e** goes out ~100ms after the first world frame; the server answers
  `7c`, and the client replies **68 96 00** ~10ms later;
- `ti` in the 7d is a **client-build constant** (`{"l":131,"c":38535}` in
  both builds) — not machine timing; we send it verbatim;
- `dq` is short (`"130X"`), `checksumRef` is 2 base36 chars, `b2` is 7
  base36 chars + `.0` — none derivable from the wire, so we send
  format-plausible values;
- spectate joins send **`01`** at open (play joins send `00`+name) — that is
  what powers joinMode `hold` below.

## What the 18:33 PLAY capture added (v3.3)

A second capture of the same day — this time a **play join that stayed
connected for minutes** — settled three things the spectate capture could
not:

1. **The all-zero `44` pid frame is NORMAL.** The healthy browser session
   received `44 00 00 00 00 00 00 00 00 00` exactly like our bots, and
   lived. v3.2's "the server denied this session AT AUTH" reading of that
   frame was wrong and is retired — the kick is decided LATER, by what the
   client does (or doesn't) send **after** the world stream starts.
2. **The play client sends a `d9` frame ~11ms after the first `0x02`**
   (UTF-16LE payload, stable per user). The v3.2 bot never sent any d9 —
   the one auth-adjacent frame still missing from our flow. The bots now
   send `d9` + their own name 8–20ms after spawn.
3. **The play client streams `0x10` mouse from +3ms after the join packet,
   BEFORE the challenge** — the session is never silent between join and
   spawn. The bots now park their cursor near map center with a gentle
   drift from connect until spawn (`handshake.preAuthMouse`, default on).

Same-capture statistical fixes: on the real machine, `cv`/`au` and mx parts
2–3 were **identical across sessions 15h apart** — they are device
constants, not per-session randomness. Each bot now keeps them stable per
identity (only mx part 1, `vp`, `dq`, `checksumRef`, `b2` stay
session-random, like the real client). The `vp` viewport is generated in
the live-observed shape (`vw ≈ 76–80% of screen width`, `vh ≈ 97.4%` of
height). And every hub/bot log line now carries a wall-clock
`[HH:MM:SS.mmm]` plus per-connection `+Nms` — so when a kick happens you
can see exactly which step it followed.

## Connect-first, spawn-later (joinMode)

```
"joinMode": "hold"   // in config.json
```

With `hold`, every bot connects as a **spectator** (`01` join), completes the
full auth handshake, and then just watches — exactly the flow in the
2026-12-16 capture. A controls bar appears under the HUD pill:

- **slider `n/18`** — how many bots are spawned (live). Bots beyond `n`
  despawn back to spectate; bots under `n` spawn (a `00`+name join on the
  existing session).
- **SPAWN / DESPAWN** — spawn or despawn all of them at once.

Caveats (honest): whether the real server accepts a **late `00`+name on a
spectate session** (and a `01` back to spectate) is unverified — the mock
server accepts both. `joinMode: "instant"` (default) keeps the proven
name-at-connect flow, and the slider still works (it just controls
spawn/despawn of already-authenticated bots).

`joinMode: "auth"` is the minimal experiment: bots connect and complete the
**auth handshake only** — no join packet at all (no `01`, no `00`) until
you spawn them. Good for isolating "does the server even accept my
connection" from "does it accept my join".

## Transport: direct vs tunnel

The v3.2 live tests (18 bots via 9 proxies, `--direct`, and `--tunnel`)
produced a clean result: **every transport gets the full handshake, the
world stream — and then the 1008 kick ~1–2s after spawn.** The v3.2
theory that the all-zero `44` pid frame meant "denied at connect" was
wrong (see the 18:33 capture above): the browser gets the same frame and
survives. The kick is a **post-spawn verdict**, and since tunnel mode
(also kicked) reproduces the browser's exact TLS/upgrade, the flag is in
the **frame stream**, not the transport, the IP, or a login state —
which is exactly why v3.3 adds the missing d9 + pre-auth mouse frames.

```
node server.js test --tunnel      # through your browser (perfect transport)
node server.js test --direct      # no proxy — your real home IP
```

`transport: "tunnel"` in config.json (or `--tunnel`): the bot's socket is
**opened by your browser** (userscript 2.9.1 relays it) — real Chrome TLS,
real upgrade headers with cookies, by construction. The hub still runs the
whole protocol brain (7B/e2/7d/e5/7e/68/d9/mouse); only the bytes travel
through the page. All bots then share your browser's IP (proxies are
ignored) — that's the tradeoff for a perfect transport.

Reading the result (with v3.3 timing logs — every line has a wall clock
and `+Nms` since dial):

- **kicked right after `▶7e` with no `◀7c`** → the server rejected the
  fingerprint pair (7d/7e) — but note the crypto is bit-exact against all
  captures, so at that point the remaining suspect is statistical
  (device-stability, covered in v3.3) or something off-wire.
- **kicked after `◀7c server confirm`** → the session was ACCEPTED; the
  kick is behavioral (input pattern / timing), not auth.
- **`--direct` works, `--proxy 0` doesn't** → the datacenter proxy IPs
  are the flag, not the transport.
- The `died after Xms alive (...)` line now tells you how long the session
  lived — compare against the handshake timestamps right above it.

## Quick start

1. Install [Node.js](https://nodejs.org) 18+ (Windows: just the MSI).
2. In this folder: `npm install`
3. Your 9 proxies are already in `config.json`. Start the hub:
   `node server.js` (leave the window open).
4. Install `userscript/gota-bots.user.js` in Tampermonkey → open gota.io →
   join a game. The status bar (top-center) shows
   `bots 0/18 → 18/18 · ws · hooked · E split · hold R feed`.

Bots auto-start when you join a server, auto-respawn when they die, follow
you when you switch servers, and stop when you disconnect for >15s.

## Verify everything BEFORE going live (2 minutes)

```bash
node lib/crypto.js selftest    # 29/29 must pass — THREE live golden-vector
                               # sets: 2026-12-15 (7A→"1PI1K0Z") and
                               # 2026-12-16 (7A→"1VV3RXJ", e2, the full 558B
                               # 7d with salt==t3, and 7e.s==base36(fnv(mx)))
node server.js demo            # full offline rehearsal against the mock
                               # server: spectate connect, handshake (7B+e2
                               # burst, 7d salt=t3, e5, 7e, 68), late spawn,
                               # despawn, mouse relay, split, feed, death +
                               # respawn — ~25s, zero risk
```

The live vectors come from the capture of the real client
(wss://213-245-254-51-ip.gota.io:1508, 2026-12-15): if selftest is green,
your machine reproduces the exact bytes the real client sent.

Cross-check the solver against your own tools anytime:

```bash
node server.js solve 7a05...        # 7B answer + parsed challenge
node server.js e2 7a05... camlan    # e2 digest (gota.io)
node server.js e2 7a05... std       # for play.gota.io (needs stdKeys, below)
```

## First live connection (single bot, full logging)

```bash
node server.js test --proxy 0        # via proxy 0; waits for the userscript
node server.js test --direct         # without proxy (your real IP)
node server.js test --url wss://213-245-254-51-ip.gota.io:1508 --proxy 0
```

You'll see every frame hex-dumped. A good run replays the live client timing:

```
[B0] connected to … as "wolfe" (instant)
[B0] TX 00 join name "wolfe" (pre-auth)
[B0] ◀7A ver=5 room=… table=[…]
[B0] ▶7B answer=… + ▶e2 (same tick, live-client timing)
[B0] ▶7d 555B (salt=t3 ✓, mx=v5|XXXXXX|XXXXXX|26XX|XXXXXXX)
[B0] RX 47 ping/ack
[B0] ▶e5 capture
[B0] alive — 0x02 world stream started
[B0] ▶7e v:5|h:…|f:0|s:…|p:…|q:…|r:…
[B0] TX 68 96 00 (after 0x7c)
```

## Commands

| command | what it does |
|---|---|
| `node server.js` | run the hub (normal mode, waits for the userscript) |
| `node server.js test [--url u] [--proxy i\|--direct] [--profile p]` | 1 verbose bot, hex-dumps everything |
| `node server.js demo` | offline rehearsal against `tools/fake-server.js` |
| `node server.js solve <7a-hex>` | print the 7B answer + parsed challenge |
| `node server.js e2 <7a-hex> [camlan\|std]` | print the e2 digest |
| `node server.js selftest` | crypto selftests (incl. live vectors) |
| `node server.js proxies` | show parsed proxies (masked passwords) |
| `node tools/fake-server.js [--port 9100] [--auto-kill 30]` | mock game server (`GET /kill`, `GET /stats`) |

## config.json

```jsonc
{
  "hubPort": 5000,          // hub listen port (userscript defaults to 5000)
  "profile": "auto",        // auto | camlan | std
  "botsPerProxy": 2,        // 9 proxies × 2 = 18 bots (add a 10th -> 20)
  "botName": null,          // null = humanlike random names; "x" -> x, x2, x3…
  "joinMode": "instant",    // instant = name at connect (proven flow)
                             // hold = spectate join, spawn via the HUD slider
  "connectStaggerMs": [700, 2200], // bots connect one by one, never a burst
  "proxies": [              // your 9 are pre-filled. Formats:
    { "host": "1.2.3.4", "port": 8000, "username": "u", "password": "p", "protocol": "auto" }
    // "1.2.3.4:8000:myuser:mypass"     "myuser:mypass@1.2.3.4:8000"
    // "socks5://myuser:mypass@1.2.3.4:8000"     protocol: auto|socks5|http
  ],
  "mouseHz": 25,            // 0x10 rate per bot (the real client sends ~25)
  "splitStaggerMs": [45, 70],   // anti-sync jitter between bot splits
  "respawnDelayMs": [1000, 3000],
  "handshake": {
    "sendClientHello": true,   // f0 05 + 47 at connect (live-captured)
    "nameAtConnect": true,     // 00+name BEFORE auth (live-captured, instant mode)
    "pingIntervalMs": 25000,   // periodic 47 keepalive (0 disables)
    "d7DelayMs": [5, 15],      // 7d follows the 7B+e2 burst by ~10ms (live)
    "e5Style": "capture",      // e5 after the auth ack: "capture" (replay the
                               //   live bytes) | "rtt" (plug in measured RTT) | "off"
    "send7e": true,            // 7e after the first world frame (s = fnv(mx))
    "sevenEDelayMs": [80, 150],
    "send68": true,            // 68 96 00 answer to the server's 7c
    "mouseAtConnect": false,   // one pre-auth 0x10 (spectate clients do it)
    "e2FrameStyle": "capture", // "capture" (live: [e2][01][00][hex][00]) | "len16" | "raw"
    "sendLegacyHello": false   // old 0xFF "Gota.io 3.2.13" hello — knob only
  },
  "stdKeys": { "ivA": null, "ivB": null }  // play.gota.io IVs — see below
}
```

### stdKeys (only needed for play.gota.io)

The camlan (gota.io) e2 key is embedded and live-verified. For
**play.gota.io** you must paste the two 96-byte IV blobs from your RE notes
(only their first 8 bytes were in the report):

- `ivA` = the 96B blob at wasm data offset 2078284 (starts `f4e6e97b38bf7da0…`)
- `ivB` = the 96B blob at wasm data offset 2078380 (starts `aae8d0bdd5df7957…`)
  (they're in your `scripts/std-e2-drive.mjs` / the PPidl-RN.wasm data section)

As hex strings, 192 chars each, into `config.json → stdKeys`.

## Keybinds

`E` split, `R` feed (hold) — wired via `event.code`, so they follow your
keyboard layout, and they never fire while typing in an input. The bots ALSO
mirror your own split/feed packets (`FOLLOW_MASTER_ACTIONS` in the
userscript): when you split or hold-feed yourself, the bots do it too.
To change, edit the constants at the top of the userscript. Avoid G/T/W.

## Troubleshooting ladder

The offline layers are proven (selftest 29/29 + demo with full sequence
validation + integration). Live failures will be in one of these spots —
flip one knob at a time, rerun `node server.js test`:

| symptom | knob | try |
|---|---|---|
| HUD says `engine BLOCKED (CSP?)` | page injection | the page-world `<script>` injection was refused by the site's CSP — report it (fallback: Tampermonkey → script settings → Inject Mode → Instant) |
| HUD says `waiting for game…` (no URL) | userscript hook | open the page console (F12, top frame): `__gotaBots.stats()` — if `gameUrl` is null and `frames` is 0, the hook didn't fire; also check `otherUrls`. `__gotaBots` undefined = old v2.0 script still installed — install v2.8.0 |
| `node server.js proxies` shows 1 placeholder | stale config | you unzipped an old build — re-download; config.json must list your 9 real proxies |
| no 7A arrives after connecting | `handshake.sendLegacyHello` | set `true` (old `0xFF` version hello) — some servers gate the challenge |
| server closes right after `▶7d` | `handshake.pingIntervalMs` | try `0` (no periodic ping) or `30000` |
| server closes after 7B | `profile` | force `camlan`/`std` (auto-detect comes from the browser-reported URL) |
| connect instantly refused | Origin header | try `pageOrigin: null` in config |
| kicked ~10-30s after auth (1008 Invalid session) | — | paste the hub log. v3 already sends everything the 2026-12-16 capture shows (salt=t3, e5, 7e, 68, burst timing) — if it STILL kicks, the next suspects are: the 7e h/p/q/r hashes (not wire-derivable; if the server whitelists them per client build, capture your own client's 7e via the TX census and we'll add an override), or the e5 varying byte |
| bots spawn then die instantly | — | paste the hub log (all frames are hex-dumped in test mode) |
| only 1 bot runs | — | `node server.js test` is 1 bot BY DESIGN. Normal mode = 9 proxies × 2 = 18; they also connect staggered (0.7-2.2s apart) so give them ~30s to all come up. `count` in config overrides |

**What v3 now sends that v2 never did** (all from the 2026-12-16 capture):
the 7d `salt` (=t3, session-bound), the `checksumRef`/`b2`/short `dq` fields,
the 7e string (with `s` = base36(FNV-1a(mx)) matching our own 7d), e5 after
the auth ack, 68 after the 7c, and the live-client burst timing (7B+e2 same
tick, 7d +5-15ms).

**Also note:** the game has a domain kill-switch — running this against a
mirror domain hard-freezes the tab. On gota.io / play.gota.io it never trips.

## What's proven offline (this package)

- **7B solver: exact on THREE live captures** — 2026-12-15 (`7a 05 c2 2d …`
  → `"1PI1K0Z"`, byte-identical 19B frame), 2026-12-16 (`7a 05 2c 04 …` →
  `"1VV3RXJ"`, byte-identical frame), and the P5 vector `3066703493 →
  "1EPU3K5"`.
- **e2: exact on two live captures** — same challenges →
  `dedcdd4bfc5743d4bad15251d3f2b443` and `05dce0cb4047308946bdc3f7b40fed29`
  in the captured 36B framing (plus the P8 vector — three sessions agree on
  the 128B camlan key and stock-SHA-256-rounds compress).
- **7d: salt + full plaintext verified** — the seed formula
  `t3^randmagic^t1^t0^nonce^room` + xorshift32 keystream decrypts the
  2026-12-16 capture's full 558B JSON, which pins down: `salt` == t3
  (signed), `ti` == `{l:131,c:38535}` (build constant), short `dq`,
  `checksumRef`, `b2` — all now reproduced by `lib/fp.js` per-connection
  (the salt is computed from the live 7A each time).
- **7e: the s==fnv(mx) pair is golden-vectored on both client builds**
  (camlan `11N9FYF`, std `6BA007`); the bots compute `s` from their own mx,
  so the pair always matches.
- connect sequence replays the live client: `f0 05` + `47` + join burst,
  7B+e2 same tick, 7d +5-15ms, e5 after the ack, 7e +80-150ms after the
  first world frame, 68 after the 7c
- integration: hub protocols, spectate + late-spawn (hold mode), mouse
  relay, 0xCB split, D7/D8 feed, 0xF0 death detection, respawn — and the
  mock server now VALIDATES the whole thing (★ SESSION VALID = the
  byte-level bar the bots must clear; run `node tools/fake-server.js --strict`
  to make it kick 1008 on any miss, like the real server would)

## Layout

```
server.js                    hub + CLI
lib/crypto.js                7A/7B VM, e2 (camlan+std), 7d, fnv1a32, selftests, CLI
lib/packets.js               wire builders/parsers (hello/ping/0x00/0x01/0x10/0xCB/0xD7/0xD8/e5/68/7e…)
lib/fp.js                    per-bot identity + 7d fingerprint (salt=t3) + 7e string (s=fnv(mx))
lib/bot.js                   one bot: dial → hello → auth (live timing) → alive/observing → relay → respawn
lib/manager.js               bot pool, staggered connects, proxy rotation, live-slider, command fan-out
tools/fake-server.js         mock game server — validates the full live sequence (★ / --strict 1008)
userscript/gota-bots.user.js the browser side (realm-bridged WS hook + HUD slider/buttons, v2.8)
docs/capture-2026-12-16.md   the capture analysis this version is built on
config.json                  settings + your 9 proxies (pre-filled)
```
