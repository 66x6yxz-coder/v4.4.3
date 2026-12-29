# Progress — session 12 (2026-12-21/22, v3.4.4)

## The 7.5s-stall killer is found, reproduced offline, and fixed

The 23:44 `test --proxy 3` run (v3.4.3) finally showed the whole story:

```
[B0 +1228ms] TX 00 join name "wolfe" (pre-auth)
[B0 +1287ms] alive — 0x02 world stream started      ← world BEFORE the challenge
[B0 +1425ms] RX challenge(7A) 43B …                  ← and then NOTHING
[B0 +2286ms] RX leaderboard …                        ← last frame the server ever sent
[B0 +8813ms] world stream stalled >6.5s — treating as dead
```

No `▶7B`, no `◀7c`. The world stream STARTED before the 7A arrived, which
flips the bot to state `spawned` — and v3.4.3's `_onChallenge` guard

```js
if (this.state !== 'challenge' && this.state !== 'authed' && this.state !== 'observing') return;
```

silently ignored the challenge of any already-spawned bot. The server waits
~1s for the answer, then ghosts the unregistered session; the 6.5s watchdog
turns that into the famous "died at ~7.5s (stalled)" — on every IP, direct
included, which is exactly what we saw. `--hold` bots lived because their
state is `observing`, which the guard allowed. The 12-17 comment above the
guard ("world at +1592ms, 7A at +1870ms, kick when it went unanswered")
documented the same ordering for SPECTATE and patched `observing` in — but
nobody added `spawned`, i.e. the instant path.

A second trap sat behind it: the post-7d `7e` scheduling only ran for
`hold`/`auth` modes. A world stream that starts before the challenge never
re-runs `_onAlive`, so instant bots would never have sent the 7e either.

## The fix (v3.4.4)

1. `_onChallenge` answers in ANY state — idempotent by flag, not by state:

```js
if (this._challengeAnswered) return;
this._challengeAnswered = true;
if (this.state === 'challenge') this.state = 'authed'; // spawned/observing keep their semantics
```

2. the post-7d `_afterWorld()` scheduling now runs in EVERY mode (the
   `_7eSent` flag keeps the normal ordering single-shot).

3. userscript 2.9.3 — the live self-test verdicts (✅/⚠) only printed when
   the hub SAW the browser's 7A live; in the user's runs the browser joined
   before the hub started (7A landed ~100ms before the hub listened) or only
   same-socket-respawned (no new 7A at all). The userscript now caches the
   last 7A + the browser's own 7B/e2 answers and replays them on every hub
   (re)connect — the verdicts print at hub startup. Join again for a FRESH
   self-test.

4. pinned exits (`test --proxy N` / `--direct`) now wait out
   `silentKickCooldownMs` (50s default) after `challenge-timeout` /
   `no-challenge` too — the 23:44 run re-dialed the ghosted proxy [3] at
   +5.8/+8.4/+13.1s, burning four attempts inside the ~50s session-memory
   window.

## Offline proof

`tools/test-instant-fix.cjs` replays the live ordering (join → world +59ms →
7A +197ms late) against a mock gota server:

```
OLD lib (3.4.3): 7B NO · e2 NO · 7d NO · e5 NO · 7e NO · 68 NO   → FAIL (bug reproduced)
NEW lib (3.4.4): 7B YES (bit-exact) · e2 YES (current key) · 7d salt==t3 YES ·
                 e5 YES · 7e s valid YES · 68 after 7c YES · alive past the watchdog → PASS
```

`node server.js demo` (offline, tools/fake-server.js): 2/2 SESSION VALID,
late SPAWN → alive, despawn, 0xF0 death → same-socket respawn all work.
`node lib/crypto.js selftest` → 29/29 PASS.

## e2 key status (unchanged from v3.4.3, now VERIFIED offline as far as offline goes)

- new key `30bc43fb…c83152` @0x33a70 of wasm `000db29a` (raw, right after the
  digit-pair table — same rule that yields the old key @0x33c10 of `000db96e`)
- algorithm proof: all Dec-17 captured (7A → e2) pairs reproduce bit-exact
  with the OLD key through the SAME pipeline — only the key ever rotates
- definitive confirmation = the retro-armed live self-test printing
  `✅ browser e2 == our e2Digest` on the user's next run
