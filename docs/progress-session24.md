# Session 24 — 2026-12-26 — THE ~110s MYSTERY SOLVED: it's the round clock

## The discovery (from the user's own WS-logger capture, "fatahh file.txt")

Buried under thousands of world frames, `0x46` system messages (UTF-16LE text):

    [08:48:40.837] ▼ IN "Server resetting in 3 minutes."
    [08:49:40.835] ▼ IN "Server resetting in 2 minutes."
    [08:50:40.834] ▼ IN "Server resetting in 1 minute."

User joined 08:48:23.129 → the round was going to reset at **+197s**. The capture
ends at 147s — 50 seconds short of the event. **The game server runs ~5-minute
rounds and every connected client is expected to re-send `00+name` at T-0.**

Cross-check vs our own decay-e0 (same server `213-245-254-51-ip.gota.io:1503`,
3h earlier): "resetting in 4 minutes" at +25.3s, "in 3 minutes" at +85.2s →
reset due +265s. Gap between the two reset instants: 2:59:57 ≈ 36 × 300s.
**Reset cadence: ~300s, on a fixed wall-clock schedule (:41 past the minute
in every capture — 08:11:41, 08:26:41, 08:31:41).**

## What actually happens at T-0 (live capture, reset-cross-e0.log)

  +179.9s  RX "Resetting Server..."  + a FRESH `0x44` pid + an EMPTY `0x31`
           → the WebSocket is NOT closed. No close frame. No `0xF0` spectate
           stream. The server just waits for the client to send `00+name`
           again and drops it into the new round, same session.
  +181.9s  empty leaderboard (0x31)
  +187.3s  our v3.4.x bot sat silent → 6.5s watchdog tore the HEALTHY socket
           down as `stalled` → manager waited the 50s anti-ghost floor.

That was the whole "~87-166s death" phenomenon: **not a kick, not IP burning,
not the account, not the fingerprint — the round clock.** A real browser
auto-respawns into the new round (that's why guests "play forever"); the
user's 7 proxied clients each died at (time-of-join → next reset), and the
330ms double-death was two clients crossing the same reset.

## The fix (lib/bot.js + lib/packets.js, v4.x "round reset")

- `packets.js`: `systemText(buf)` — UTF-16LE decoder for `0x46` frames.
- `bot.js` `_onFrame`: `case 0x46` decodes + logs every system message and
  triggers `_roundReset()` on `"Resetting Server..."`.
- `_roundReset()`: for a spawned bot → state `respawning`, clear the
  per-dial challenge flags (fresh pid ⇒ fresh session semantics), re-send
  `00+name` after the normal 400-1200ms cell-respawn delay — the same
  same-socket rejoin the real client uses. 5s guard falls back to a full
  reconnect (emits `respawn-timeout`, which the manager respawn-classifies
  on the FAST path — never the 50s ghost floor). Spectators need no rejoin.
- `demo` regression passes; crypto untouched.

## Live verification (reset-verify-e2.log, exit n23w9, 08:29-08:35 UTC)

    08:30:03  leaderboard: wolfe(1963)           ← spawned, on the board
    08:31:41.675  RX "Resetting Server..."
    08:31:42.437  rejoin — TX 00 name "wolfe" (same socket, no new handshake)
    08:31:42.700  alive — 0x02 world stream started
    08:31:44.291  leaderboard: wolfe(1963)        ← SAME pid slot, back on board

**Round-boundary downtime: 2.6s. No re-challenge — the session persists.**
Healthy uptime on this dial: 102s (round 1) + 207s (round 2) ≈ 310s.

## Still real: the mid-round post-auth silent cut (IP reputation)

Separate phenomenon, unchanged by the reset fix:
- n23x1 (88.74.166.88): ALIVE 08:08-08:16 (full round + reset rejoin),
  then its 08:21 dial was cut at +15s; re-dials ghosted at +7.5s → BURNED.
- n23w9 (87.172.176.178): healthy 310s, then cut mid-round at 08:35:10 with
  zero warning frames; re-dial ghosted at +7.5s.

Pattern: exits with several same-morning sessions eventually enter the cut
state; n23x1 recovered once before after ~24 min of rest. The burn registry's
quarantine (3 strikes) is correct protection — do NOT hammer a cut exit.
Fresh-minted + warmed exits pass (waves n23w3/w6/y7/w9/x1 all ALIVE at 07:xx).
`node server.js exits --reset <key>` re-queues when an exit has rested.

## Pipeline implications

- Per-round lifecycle: join → 7c → board in ~5s → play ≤300s → reset → 3s gap
  → next round. "Leaderboard ≥60s" is met ~30x over per round.
- Fleet mode already rotates exits on death; resets no longer produce deaths.
- Warm decay confirmed ≥ 47 min (n23x1 warm at 07:21 spawned clean at 08:08).
- Next: exercise `botsPerProxy: 2` (user-confirmed 2 players/IP cap) and a
  fresh-mint wave for the remaining exits.

---

# v4.2.0 — AUTO-WARM on `node server.js` (same day, evening)

The user asked: "does it take all proxies and do the warming thing dynamically
for each proxy, automatically, when I run node server.js?" Answer now: yes.

## What was built

- **tools/auto-warm.js** — the orchestrator, called by server.js BEFORE the
  bots dial. Pool = config.json `proxies` + proxies.txt (session-aware dedup,
  same order the BotManager dials). Per exit, dynamically:
  1. fresh cf_clearance in the jar? → boot-warm replay only;
  2. no cookie + geekproxy-shaped line → NSL solve (~$0.001, success-billed,
     gateway HTTP port 8989) → exit-IP resolve (ip-api through the SOCKS
     port) → `scripts/nsl-wire.mjs` → boot-warm;
  3. boot-warm replay (tools/boot-warm.js: page + assets + servers + RTDB,
     3 lanes in parallel);
  4. `tools/.auto-warm.json` remembers the warm — exits warmed <45 min ago
     WITH a still-fresh cookie are skipped on the next boot (no re-pay).
- **server.js** — boot order is now: proxy-account gate → AUTO-WARM → hub.
  `--no-warm` skips, `--warm-only` warms and exits. Flags `--only/--at-once/
  --force/--solve-off` pass through (values included — a plain .filter()
  dropped the `--only 999` value and silently warmed the whole pool; fixed
  and re-tested). config.json `autoWarm: true` (default on).

## Live verification (2026-12-26 evening, all 9 pool exits)

Full run: 267s, exit code 0, ~$0.009 NSL total (9 solves incl. the
accidental first partial run — every solve SUCCESS, ~13-25s each).

- 4 exits boot-warm fully clean (`warm`), 5 `degraded` (camLAN page 403-
  challenged at cookie-age <60s — documented NSL empirics: clearance often
  needs a couple of minutes before non-solver clients pass; servers + RTDB
  still replayed, exit identity checked, DONE reached).
- Skip logic proven live: n23x1 was re-warmed 5 min later → "cookie jar has
  a fresh cf_clearance — no solve needed" (no double-pay).
- Exit drift caught on camera: n23w9 wired as 87.172.176.178, boot-warm
  ended on 92.62.121.84 (Cyberzone, datacenter class — gota's servers API
  served it a literal "VPN Detected" block page). That exit is bad on the
  origin side; the registry already treats drift as a fresh cold exit.

## Release

- package.json 4.2.0 · demo regression PASS (handshake, spawn, death →
  respawn rejoin, zero errors) · `node server.js --warm-only --solve-off
  --only 999` integration test PASS (flags forwarded, hub skipped).
- Shipped as download/gota-v347-v4.2.0.zip (lib, tools incl. auto-warm,
  scripts/ NSL pair, userscript, docs; no node_modules/.git/logs).

---

# v4.2.1 — the user's 29-exit boot + one flagged exit, diagnosed (same day, night)

## What the user's log actually showed

- **Run 1 (29 exits)**: NOTHING failed — 5 solves OK in ~107s, then Ctrl+C.
  Sequential solving of 29 exits ≈ 12-15 min and ~29 solves; the NSL balance
  (~25 solves) could not cover it. Working as designed, just slow + tight.
- **Run 2 (3 exits)**: B1 dkxepv6iq failed `connect failed via all
  transports` in 546ms. Reproduced from the sandbox with the user's exact
  session (scripts/diag-httpdial.js): **curl:35 — the game origin refuses
  the TLS handshake from exit 83.135.11.222 (1&1 Versatel) on BOTH the
  http:8989 and socks:1080 ports**, while the same boot-warm's 443 traffic
  tunneled fine (and its camLAN page was 403-degraded too). yf7ypcxxia
  (79.243.254.97, Telekom Bonn) passed everything on both ports. Verdict:
  one origin-flagged exit IP — not sus-join detection, not timing, not the
  account. No bot had even reached the game server at that point.
- NSL question settled: the solver needs the HTTP endpoint (chokes on
  SOCKS), which is why auto-warm always solves via :8989; geekproxy's 1080
  and 8989 hit the SAME session exit, and the bots dial fine through either
  port. socks5:// and http:// lines may be mixed in proxies.txt freely.
- n23x1 was "BURNED (stalled ×3)" — those strikes were the PRE-FIX reset
  watchdog's false positives. After updating: `node server.js exits --reset all`.

## v4.2.1 changes

- lib/bot.js: dial errors are now normal log lines (were dlog/debug-only —
  the user's log hid the curl reason entirely). `connect-failed-tls`
  emitted when the last dial error is curl:35/16 (origin refused the exit's
  TLS through a live tunnel).
- lib/exits.js + lib/manager.js: `connect-failed-tls` classifies as
  `preauth` (exit strike toward burn) and rotates the bot off the exit with
  pre-auth cooling — a flagged exit burns itself out in 3 tries instead of
  endless retry churn; the gateway is NOT penalized (both ports tunneled).
- tools/auto-warm.js: random pacing (user request): random 1.5-6s between
  NSL solves, random 0-5s boot-warm start jitter (config warmSolveGapMs /
  warmJitterMs); prints the solve-cost estimate BEFORE spending ("this boot
  needs ~N solves ≈ $X"); no pool-size limits anywhere.
- scripts/diag-httpdial.js: one-command HTTP-vs-SOCKS dial repro tool.
