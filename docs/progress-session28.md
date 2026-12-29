# Session 28 — 2026-12-27 — v4.3.2: the live hardening run (proxies + NSL green-lit)

The user's brief: the ChatGPT/fatahh packet analysis (the 13-byte `00`, the
`47` heartbeat, the lone text `0`) plus a green light to **spend real proxy
traffic + NSL credits** to "check any theories and harden the script so it
all runs like smooth butter." Spent this session: **~$0.006 NSL (18 → 12
solves left), a few hundred KB of geekproxy traffic** — and it bought the
answers below, all live-verified.

## 1. The fatahh capture vs the bot, byte for byte (cost: $0)

- **The 13-byte `00` packet is the JOIN packet, not a handshake/ID.** Bytes:
  `00 62 00 6f 00 62 00 62 00 79 00 00 00` = `0x00` + **"bobby"** UTF-16LE +
  `0000` terminator — exactly our `namePacket()` format. ChatGPT's "identifies
  the client or its protocol version" guess is wrong; there is nothing to
  miss: our bot sends the same packet (at open in instant mode, at SPAWN in
  hold mode — the shipped default).
- **Real client open burst** (08:48:23.129–.130): `f0 05` + `47` + `00+name`
  same tick → mouse `10` at +14 ms → 7A at +24 ms → 7B+e2 → 7d (569B) →
  47-ack → e5 → d9 rename → 7e → 68 → **◀7c** → 0x02 stream. Our bot mirrors
  this (joinMode `hold` delays only the `00+name` to SPAWN, live-proven OK).
- **`47`**: client-initiated every ~30 s, server echoes in ~25 ms. Our bot
  sends it at open and every 25 s (tighter than the client). NOT a server
  alive-check — missing it was never the ~110 s cause.
- **Lone text `0` every 45 s**: Firebase RTDB keepalive on the OTHER socket
  (outgoing, no reply) — confirmed irrelevant to the game server.

## 2. The ~110 s mystery — closed with live proof (the big one)

Bolt `wss://213-245-254-51-ip.gota.io:1503` (fatahh's server, Self Feed
mode): **rounds are ~108–115 s there.** Observed this session:

- B0 spawned 04:29:53 → **"ROUND RESET — rejoining same socket"** at +232 s
  → `00+name` on the same socket → **alive again 600 ms later, $0 spent**.
- Next cycle: B7/B4/B0's streams stalled within seconds of each other at
  +46–89 s lives (the reset arriving WITHOUT the marker) → old code would
  pay a full redial; a bot that spawned right after a reset lives ~110 s.
- **Three reset shapes, all seen live**: (1) 0xF0 marker → same-socket
  rejoin (600 ms), (2) the stream just resumes (bots re-alive at +52/+55 s
  with zero action), (3) silent stall → session genuinely dead (room torn
  down; a `00+name` on the old socket is never acknowledged — tried twice
  live) → fresh dial it is.
- So: **no keepalive bug, no handshake bug, no server restart** — the
  "joins for sec then leaves at ~110 s" on this server family is just
  join-to-next-reset time on a ~110 s round clock. (Session 24's ~300 s
  clock was a different server/mode.)

## 3. Hardening fixes found BY the live run (the "smooth butter" work)

### 3.1 Initial-wave slot pileup → burned its own best exit (FIXED)
The first farm run put **15 of 18 bots on ONE warm exit** (n23w6): the
initial wave hands out every slot in one synchronous tick *before any bot
exists*, so the slot-aware load map saw nothing. The server enforces ~2
sessions per exit IP → the excess got stonewalled (`challenge-timeout`) →
**15 strikes → the farm burned its own best exit** and churned respawns.
Fix: **dial claims** (`_claims` map) — a slot is claimed at pick time and
released when the dial goes live; `_liveLoad()` counts bots + claims.
Verified live: 4 warm exits × botsPerProxy 2 = **exactly 8 dials, 10
held**, spread 2-per-exit, zero pileup.

### 3.2 Cold-exit dialing = pure waste (FIXED, default ON)
With warm exits known, dialing cold/business exits is ~100% join-dropped
(session-25 A/B) and costs exit traffic + registry strikes every attempt.
**`dialWarmOnly`** (default true, `--dial-any` per run): bots beyond warm
capacity HOLD (dial when a slot frees / an exit warms up). The hold-release
poll re-checks `_dialableExists()` (same filters, no side effects), and
released slots are claimed across the dial gap. Verified live: held bots
woke within 15 s of a slot freeing and joined (B6 "jax" alive).

### 3.3 Silent-stall resets paid a full redial every ~110 s (FIXED)
A stalled spawned stream now routes through the same `_cellDied()` reset
path first (same-socket `00+name`, the built-in 5 s guard falls back to a
full reconnect when the session is really dead). Cost when it fails: +5 s;
saves a full exit dial when it lands. Live-verified both ways.

### 3.4 `--url` headless farm target (NEW)
`node server.js --url wss://host:port` dials the farm without the
userscript (same `handleMsg({t:'server'})` path) — this whole session ran
headless from the sandbox; also useful to pin a server without the browser.

## 4. Everything else that got re-proven live

- **Restart-revive (v4.3.0)**: 3 exits revived for **$0 in 3 s** (page 200
  with the stored clearance after the 280 s jar TTL — the designed probe).
- **Parallel warm + class gate + lean warm (v4.3.1)**: 4-exit warm done in
  **33 s** (n23w3's exit drifted to business class mid-boot → **refused
  BEFORE the NSL spend**, as designed). Fresh server list captured as a
  by-product (Anubis/Beta/Bolt/… live census).
- **Exit drift is fast**: several session words' exits changed class
  overnight (n23w3: Telefonica→NetCologne→Stiegeler; n23y2: hosting→
  Telefonica). The registry's drift detection resets warmth per IP and the
  class gate re-judges per boot — working as designed, worth knowing.
- **The 1008 identity sweeps in this sandbox are a donors.json gap, not an
  exit verdict** (no browser here to harvest donors): B1/B2 got swept ~30 s
  after spawn repeatedly; the v4.0.1 exemption correctly recorded history
  only — w9 stayed 0 strikes through all of it, and a >10 s life still
  scores a 'pass' that keeps the exit warm (B0's 106 s life).
- **Traffic reality check**: a spectate-hold bot is cheap; the expensive
  parts are NSL's solve-page fetches (~100–300 KB, not billed to us) and
  full redials. The stall fix + warm-only dialing + claims cut all three
  waste classes the user was worried about.

## 5. Verification

- `node --check` clean on every edited file (server.js, lib/manager.js,
  lib/bot.js + re-check of the v4.3.1 set).
- **Demo regression PASS** twice (before and after the stall fix): farm
  size transparency, 7A→e2→7d/7c both bots, spawn → alive, 0xF0 death →
  **same-socket rejoin 704 ms → alive**, zero error/undefined/NaN lines.
- Live E2E on the real server (4 farm boots): warm → revive → headless
  dial → 2/exit cap → spawn → alive (<600 ms) → reset cycle (all three
  shapes) → held-bot recycling → no cold-exit churn.
- NSL balance live: **$0.0120 ≈ 12 solves left** (started the session at
  $0.018; ~$0.006 spent: 3 revives-free + 3 successful solves + the
  killed-mid-flight one + w3 + y2).

## 6. Release — v4.3.2

lib/manager.js (dial claims `_claims`/`_liveLoad`/`_claim`/`_releaseClaim`,
`_dialCandidates`/`_dialableExists`, warm-only `--dial-any`, hold-release
claim race fix, hold messaging), lib/bot.js (stall → same-socket rejoin
attempt with the 5 s guard), server.js (`--url` headless target,
`--dial-any` flag + KNOWN_FLAGS), config.json (`dialWarmOnly: true`),
README (v4.3.2 section, ~110 s row rewritten with live data, new ops
lines), package.json 4.3.2. Zip ships clean cookies.json/exits.json.
