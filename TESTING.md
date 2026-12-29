# v3.4.6 — how to test

## The verdict this build is built on (2026-12-21 evening, all same binary/server)

| Exit | Class (ip-api) | Handshake | Spawned? | Outcome |
|---|---|---|---|---|
| home IP (direct) ×2 | residential ISP | full + ◀7c | **YES — leaderboard, 8s/10.6s** | you hit ^C both times |
| 45.38.107.97 | EGIHosting / Heart Internet (hosting) | full + ◀7c | never on board | stalled @7.5s |
| 104.164.49.38 | EGIHosting AS18779 (datacenter) | full + ◀7c | never on board | stalled @7.5s |
| 104.239.107.47 | Web2Objects/Fastplanet (proxy host) | full + ◀7c | never on board | **1008 "Invalid session … CTRL+F5"** @+3262ms |
| 64.137.10.153 | **Datacamp AS212238 (CDN77) — sold as "German ISP"** | full + ◀7c | never on board | stalled @7.5s |

Geo, TLS build, rtt, timing were all varied — none mattered. **IP class is the
wall.** (The old "ISP/residential-grade" hope: the one business-carrier exit
tested — 1&1 Versatel — failed too. Only the real home line passed.)

## Runbook — in this order

1. **Home-IP farm probe (the headline experiment):**

       node server.js --direct --count 3

   Browser playing on the same server, userscript connected. All 3 bots dial
   from your real IP (staggered, 3s apart). Watch 5+ minutes:
   - all 3 on the leaderboard → farm works from home; raise `--count` until
     you find the per-IP session cap, that number IS your farm size.
   - only 2 live → the cap is ~2-3/IP (browser + bots); use `--count 2`.
   - any bot ghosting → note WHICH index (first dials vs later dials) and
     whether the browser got kicked too.
2. **Tunnel mode (fixed this build — retry it):**

       node server.js test --tunnel

   Keep the userscript page ON gota.io the whole time (the 21:02 run died
   silently because the page switched servers exactly as the gate opened —
   now: tn-open queues + flushes to the next page, and a lost open dies
   loudly after 12s and retries). You should now ALWAYS see
   `dialing … via browser tunnel (tn-open #N)` and either
   `[tunnel] #N open via browser` or a timeout line — never silence.
3. **Multi-bot tunnel** (after the single-bot tunnel works):
   `node server.js --tunnel --count 3` — all bots ride real Chrome TLS +
   your home IP (run-mode `--tunnel` is new in this build).
4. **Before buying ANY new proxies**, run:

       node tools/ip-quality.js            # checks proxies.txt + config.json
       node tools/ip-quality.js 1.2.3.4 …  # check a seller's sample IPs first

   Anything that prints HOSTING/DATACENTER or BUSINESS CARRIER is the class
   that gets ghosted after 7c — don't pay for it. Mobile/4G or true
   residential is what to look for; then we can geo-match identities per
   proxy as a follow-up.
5. `node tools/golden-verify-current-build.cjs` and `npm test` still pass
   untouched (crypto untouched this build).

## What v3.4.6 changed (and deliberately did NOT)

Changed: tunnel queue+flush+timeout+logging, `--direct` / `--count` run-mode
flags, `tools/ip-quality.js`, docs. NOT changed: crypto (bit-exact), identity
system, e5 (its byte-3 is clamped 32..92 like the live samples and was
IDENTICAL across today's pass and fails — exonerated), TLS profiles.

---

# v3.4.5 — how to test

## FIRST: the v3.4.4 direct run already WON (your own log)

    alive — 0x02 world stream started      +390ms
    ◀7c server confirm                     +848ms
    leaderboard: monkii(1166)               +1396ms
    leaderboard: wolfe(1167), monkii(1166) +2444ms   ← THE BOT IS ON THE BOARD
    split → 0xCB toward 7480,-6517          +5271ms   ← your keys drove it
    RX world 38B …                          +8044ms   ← ^C'd, never stalled

That is a fully-working bot: spawn, eat, grow, leaderboard, controls. If you
haven't let a direct run go past 8s — do that first (`node server.js test
--direct`, browser on the same server, userscript 2.9.3, let it run 30-60s,
play with splits/feeds). That is the new baseline.

## What v3.4.5 adds on top

1. **68 client-stat on a timer (~50-100ms after the 7e, before any 7c)** —
   the captures show the client never waits for the 7c (Play4: 68 at +199ms,
   7c only at +284ms). v3.4.4's gate was a possible deadlock; the 7c handler
   is now only a backstop.
2. **`_challengeAnswered` reset per dial** — v3.4.4's respawned bots ignored
   their new 7A (flag never cleared). Fixed.
3. **7e at capture timing**: single 140-165ms delay after the 7d.
4. **`--proxy0` (missing space) warns loudly** instead of running the farm.
5. Full-chain golden verification of every WS-logger capture:
   `node tools/golden-verify-wslogger.cjs` — Dec-17 captures match the OLD
   key, Dec-21 matches the NEW key (30bc43fb…), 7B/7d/dice match on all.

## The proxy wall, isolated (read before testing proxies)

Same binary, same identity, same server:

- residential (direct): lives and plays.
- datacenter (fresh): full handshake + ◀7c, then the world stream is cut
  ~1.5s after join → `stalled` at ~7.5s. Post-auth IP-reputation cut.
- datacenter (burned minutes earlier): no 7A at all within 5s → ghost
  window; wait ~60s between `test --proxy N` runs.

So judge proxies by the STALL TIME, not by the handshake: a proxy that gets
`◀7c` is crypto-clean; if its stream then dies ~1.5s in, that proxy's IP
reputation is the problem — no code can fix that. The realistic paths for a
multi-IP farm: ISP/residential-grade proxies, or a couple of `--tunnel`
bots on the (proven-clean) home IP.

---

# v3.4.4 — how to test (per-proxy impersonated TLS, protocol-faithful) — kept for the record

Node >= 18. First run on a new machine needs internet: `impers` downloads
libcurl-impersonate for your OS to `~/.cache/impers/` (~15 MB, one time).
If `koffi` fails to load (wrong-OS prebuilt in node_modules), run `npm install`.
Also UPDATE THE USERSCRIPT in Tampermonkey to the v2.9.3 in `userscript/`
of this zip — 2.9.3 caches the browser's 7A + 7B/e2 answers and replays them
to the hub on every (re)connect, so the live self-test verdicts print even
when the hub starts AFTER your browser already joined.

## What v3.4.4 fixed (from the 2026-12-21 23:44-23:48 runs)

1. **THE REAL KILLER — the unanswered 7A (not the IPs, not the e2).** Your
   23:44 `test --proxy 3` log:

       alive — 0x02 world stream started      (+1287ms)
       RX challenge(7A) …                      (+1425ms)   ← and then NOTHING
       world stream stalled >6.5s               (+8813ms)

   No `▶7B` line, no `◀7c`. The world stream STARTED before the 7A arrived,
   which flips the bot to state `spawned` — and v3.4.3's challenge guard
   (`challenge/authed/observing` only) silently ignored the challenge of any
   bot that was already spawned. The server ghosted the unregistered session
   ~1s later; the 6.5s watchdog turned that into the famous `+7.5s stall`.
   That is why it died on EVERY IP including your clean direct one, and why
   `--hold` bots (state `observing`) lived: the guard let THEM answer. The
   challenge is now answered in ANY state, and the 7e (fingerprint) fires
   ~150ms after the 7d in every mode (a pre-challenge world stream never
   re-runs _onAlive, so instant bots never sent the 7e either).
   Your next `test` run should print, in order:

       alive — 0x02 world stream started
       ◀7A ver=5 …  →  ▶7B answer=… + ▶e2 (same tick)
       ▶7d …  →  ▶7e v:5|…  →  ◀7c server confirm  →  ▶68 client-stat

   and the world stream must KEEP FLOWING past +8s (leaderboard/world frames)
   for the first time.
2. **The ✅/⚠ self-test verdicts are back.** They only printed when the hub
   SAW the browser's 7A live. In your runs the browser had already joined
   before the hub started (its 7A landed ~100ms before the hub began
   listening) or only same-socket-respawned (no new 7A at all) — nothing was
   armed, nothing printed. userscript 2.9.3 replays the cached 7A + the
   browser's own 7B/e2 answers on every hub (re)connect, so the verdicts
   print at hub startup; join again (menu → play) for a FRESH self-test.
3. **Pinned exits respect the ~50s ghost window on pre-auth refusals.**
   `test --proxy N` / `--direct` can't rotate the IP, so a `challenge-timeout`
   respawn now waits out `silentKickCooldownMs` (50s). Your 23:44 run
   re-dialed the ghosted proxy [3] at +5.8/+8.4/+13.1s — every dial inside
   the window both wastes the attempt and deepens the IP flag.

## What v3.4.3 fixed earlier (kept for the record)

1. **Rotated e2 key.** gota.io redeployed the game client between 12-17 and
   12-20 (wasm `000db96e` → `000db29a`) and rotated the embedded 128-byte e2
   key. Everything else in the proof stayed identical ("gota.version-proof.v1"
   message, SHA-256 pipeline, data layout — verified byte-for-byte against the
   new wasm you uploaded). The new key is in `lib/crypto.js` (`CAMLAN_KEY_HEX`,
   old one kept as `CAMLAN_KEY_HEX_LEGACY` for the selftest vectors).
   With the retro-armed self-test you should now see:

       ✅ live self-test: browser e2 == our e2Digest (version-proof CURRENT)

   If it still prints ⚠, the line carries the browser's raw 7A hex
   (`7A=… e2=…`) — paste that whole line to the agent and the key can be
   re-derived offline in one shot.
2. **Silent-kill cooldown.** After a `stalled`/`no-world` death the server
   ghost-flags the session for a while: your logs show re-dials at +2..+12s
   getting no 7A / no world, while the +57s dial spawned fine. Respawns
   after a silent kill now wait ≥50s. config: `silentKickCooldownMs`.

## What v3.4.2 fixed earlier (kept for the record)

1. **Test targets are PINNED.** While you sit in the hub/menu, the userscript
   alternates between your last two game servers every few seconds, and each
   "change" destroyed + redialed the test bot. It killed two LIVE sessions
   (proxy 1 and proxy 3 on :1504 — world stream + leaderboard flowing, ~4.5s,
   NOT kicked) mid-test. In test mode the first target now wins.
2. **`--direct` is really direct.** v3.4.1's `--direct` cleared the config
   proxies but the pool re-loaded proxies.txt — the "your real IP!" run
   actually dialed through proxy [0]. Same bug in `--proxy N`: after B0 died
   it silently rotated to other proxies. Both now pin to exactly what you
   asked for (one IP / one proxy).
3. **Spectators send NOTHING.** Real spectate captures (SpecMouse/SpecNoMouse)
   send `f0 05` + `47` + `01` and then no TX at all until the handshake —
   hold bots no longer send the pre-auth `0x10` jitter loop (and instant
   joins send exactly ONE 0x10 at join, like the captures, with a fresh
   near-center anchor — no more impossible 7131,11198 resting cursors).
4. **`d9` is OFF.** It's the multibox TAG frame (your Play4 capture: the
   server answers "Sign in with your account before using multibox").
   Plain clients never send it. Enable only for accounts that multibox.
5. **`challenge-timeout` counts as a pre-auth refusal** — rotates the proxy
   + feeds the fleet pause instead of hammering the same IP every 5s
   (B3/B5/B7/B8 fail-streaked to 5 on dead-end IPs in the 22:03 farm run).
6. **Server-change debounce in run mode**: a change applies only after it
   stays stable 8s (hub flip-flop guard).

## The 7c line is the verdict marker

The browser ALWAYS gets `7c 00 00 00` ~100-450ms after its 7e (then 31
leaderboard + the f0 stream). No bot run has EVER received it — watch for:

    ◀7c server confirm (session accepted this far)

That line = past the wall. With the e2 key fixed in v3.4.3 this is THE line
that decides everything: if the bot still dies WITHOUT a 7c, paste the last
30 lines of its log. (A wrong e2 used to be the reason for the silent
post-spawn cut — every v3.4.1/v3.4.2 session died exactly there.)

## Test order

1. `node tools/tls-check.js` — per-proxy exit + JA4 verification (no game
   servers touched; 22:02 run: 10/11 alive, [2] 198.23.243.226:6361 dead).
2. `node server.js test --proxy 3` — the one that streamed leaderboard.
   Got a tab can stay open (target pinned). Watch for 7c, then 30s+ life.
3. `node server.js test --direct` — now genuinely your IP, same TLS.
   Browser works from your IP — if the bot also dies there, IP is out.
4. `node server.js` — full farm (11 bots, 1/IP, staggered 1-2.5s + 3s/IP).

## Extra evidence the browser can give us (important)

Join a game once in your normal browser with the bots userscript
(userscript/gota-bots.user.js v2.9.2 — reinstall it if yours is older) while
the hub runs. It prints a LIVE CRYPTO SELF-TEST comparing the browser's own
7B/e2/7e with our solver:
- "✅ live self-test: browser e2 == our e2Digest" → the version-proof key is
  CURRENT for this build (the v3.4.3 goal — this is the one to watch).
- "✅ … browser 7B frame == our solve7B" / "✅ … the browser's 7e reproduces
  byte-exact" → answer + dice math current.
- Any "⚠ … SERVER BUILD CHANGED" line → paste it to the agent. The e2 line
  now carries the browser's raw 7A too, so the fix is one message away.

## Debug knobs

- `config.json -> "verbose": true` — frame-level dump of every send/recv.
- `node server.js demo` — offline end-to-end rehearsal against a fake game
  server (no internet): hold join → 7A/7B/e2/7d/e5 → 7e → 7c → 68 → spawn.
- `node lib/crypto.js e2 <7a-hex>` — prints the version-proof digest with
  the CURRENT build key.
- `docs/progress-session*.md` — what was measured and fixed, latest first.
