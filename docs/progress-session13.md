# Progress — session 13 (2026-12-21, v3.4.5)

## FIRST LIFE: the v3.4.4 `test --direct` run PLAYED

The 20:42:59 run in the user's own log is the breakthrough — read it end to end:

```
connected … as "wolfe" (instant)          +343ms
alive — 0x02 world stream started         +390ms
◀7c server confirm                        +848ms   ← first INSTANT bot to ever get it
RX world 20B … (streaming)                 +941ms
leaderboard: monkii(1166)                  +1396ms
leaderboard: wolfe(1167), monkii(1166)     +2444ms  ← THE BOT IS ON THE LEADERBOARD
split → 0xCB toward 7480,-6517             +5271ms  ← master controls work
feed start/stop (0xD7/0xD8)               +5214ms
RX world 38B … (still streaming)           +8044ms  ← ^C'd by the user, NEVER stalled
```

No stall. No kick. The bot spawned, ate, outgrew monkii, took the leaderboard,
and followed the user's split/feed — 8+ seconds of real play, killed only by
Ctrl+C. The v3.4.4 guard fix (answer the 7A in ANY state) is PROVEN live, and
with it the whole thesis: the crypto chain + sequencing is correct; the
protocol brain works.

## The controlled experiment that isolates the IP layer

Same binary, same bot identity (B0 "wolfe", mx=v5|Y7KYSM…), same server,
same everything except the exit:

- DIRECT (residential): full handshake → 7c → world streams forever → plays.
- PROXY 0/5 (datacenter, fresh): full handshake → **7c** → world cut ~1.5s
  after join → `stalled` at +7.5-8.1s. (05:45 proxy-0 run, 20:46 proxy-5 run.)
- PROXY 1/2/3 (datacenter, burned by the 20:43 farm run minutes earlier):
  connect OK, no 7A within 5s — the known ghost-window/rate-limit behavior.

So the auth layer now accepts us on EVERY exit (7c even on datacenter IPs),
and the remaining proxy wall is POST-auth: the server cuts the world stream
~1.5s in on datacenter IPs while the same session lives on residential.
That is an IP-reputation verdict, not a protocol one — and it matches the
"IP layer: partial" box we've carried since v3.4.0.

Disproved this session (with evidence): 10-too-early (the browser itself
sends 0x10 at +3ms after the join, before the 7A — PlayNoMouse1; and v3.4.4
with our same join-tick 0x10 SURVIVED on direct), 7e content / dice (golden
verification below), 7d blob (direct survived with our 553B synthetic 7d),
e5 rtt claim (direct survived with the same clamped value), mouse cadence
(user was playing during both direct and proxy runs).

## Crypto: the full chain is now golden-verified on every captured server

`tools/golden-verify-wslogger.cjs` reads EVERY join in the WS-logger captures
and re-derives it:

- 2026-12-17 captures (old build, 7 joins): 7B ✓ 7d+s ✓ dice ✓ — and e2
  matches the OLD key (CAMLAN_KEY_HEX_LEGACY) bit-exact.
- 2026-12-21 19:21 capture (current build): 7B ✓ 7d+s ✓ dice ✓ — and e2
  matches the NEW key (30bc43fb…) bit-exact.

Only the key rotates between builds; the algorithm, the message, and every
other frame are stable. `npm test` → 29/29.

## v3.4.5 changes (built on the working v3.4.4)

1. **68 fires on a timer ~50-100ms after the 7e, BEFORE any 7c** — the
   captures show +39/+50/+99/+117ms after the 7e, sometimes before the 7c
   (Play4: 68 at +199ms, 7c at +284ms). v3.4.4 only sent 68 after receiving
   7c — if the server ever wants the stat first, that's a deadlock. The 7c
   handler stays as the backstop. (Offline proof: `tools/test-instant-fix.cjs
   --no7c` — v3.4.5 sends 68 with no 7c at all; v3.4.4 does not.)
2. **7e lands at capture timing**: single [140,165]ms delay after the 7d
   (captures: +151/+153/+154/+160ms). v3.4.4 double-delayed (160-300ms).
3. **`_challengeAnswered` reset in start()** — CRITICAL respawn fix: the
   manager reuses the Bot object, so v3.4.4's second dial ignored its 7A
   (every respawned bot would have died the unanswered-challenge death).
4. Unknown CLI flags now warn loudly (`--proxy0` silently started the whole
   farm in the 20:43 run — it needs the space: `--proxy 0`).
5. Demo-mode transport fix + docs; `docs/progress-session13.md` (this file).

## Where the war stands

| Layer | Status |
|---|---|
| TLS (impersonated, per-proxy) | WON — handshakes everywhere, 7c on every exit |
| Crypto (7B/e2/7d/7e/68 + dice) | WON — golden-verified on current build |
| Sequencing (world-before-7A, 68 timing, respawn reset) | WON as of v3.4.4/3.4.5 — direct bot PLAYS |
| IP reputation | THE remaining wall — datacenter exits get the post-auth ~1.5s stream cut; residential does not. Options: better proxies (ISP/residential), or a couple of `--tunnel` bots on the home IP (direct is proven clean) |

Next: let `test --direct` run 30-60s (not ^C at 8s) to confirm long life;
play with splits; try `test --tunnel` (same clean IP through the browser's
own socket). For the farm: proxy quality is now the whole game.
