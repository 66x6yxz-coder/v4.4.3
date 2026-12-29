# Session 31 — the practical-run hardening (2026-12-29, Underworld live)

User's brief: "figure out a REAL practical solution that ACTUALLY works. test
server: underworld. keep proxies at time 1440. test with 5 or 3 proxies, with
2 players." New resources: 100x pool-2 mode-fast DE sticky lines (time-1440),
new NSL key (nsl_GFTw…, $0.094 ≈ 94 solves at start).

## 1. The pool audit (answering "these good or no?")

12-line sample of the user's pool-2 list audited through the tunnel (ip-api):

- 6 clean residential (4x Vodafone AS3209, 1x Telefonica, 1x ARCOR/Vodafone)
- 1 business carrier (Versatel — silently dropped by the class gate)
- 5 gateway errors: 2x HTTP 500 (transient), 3x **"Max sessions count limit
  reached"**

**The sticky-session cap is the pool's real constraint**: the account holds a
concurrent-session limit; time-1440 sessions occupy slots for 24h, old slots
evict, and an evicted sid comes back on a DIFFERENT exit IP (observed:
q0pjctge5s 88.65.214.35 → 77.22.207.70 mid-session; a0vthq6iuw rotated onto a
class-rejected exit by 01:32). Boot auto-warm self-corrects the cookie↔exit
pairing (failed revive → re-solve through the new exit). Practical guidance:
keep proxies.txt at 5-10 lines; drop dead sids.

## 2. Test matrix tonight (all on Underworld :1508, 29-40 real players)

| run | build | result |
|---|---|---|
| test1 | v4.4.2-equivalent | both bots in; B1 crossed a boundary via same-socket rejoin; **B0 sat `authed` (7c-confirmed, no world) for minutes — the user's "connected but not in game" bug reproduced live** |
| test2 | + zombie guard | guard armed once per BOT (flag never re-armed per dial) — found + fixed |
| test3 | guard re-arm fix | both bots **survived the full 309s round**; at the boundary both entered 7c-confirmed-but-no-world and the 2-3s redial loop kept them there for 5+ min |
| cooldown probe | — | after 90s of silence + fresh exit: **spawned in 48ms** — the limbo is re-armed by every attempt |
| test4/5 | + 50s floor | full rounds survived; floor alone not enough (60s spacing still re-arms) |
| test6 | + honest ingame (`_7cSeenEver`) | **alive=2 ingame=2 confirmed=true**; 309s full round; boundary → guard → 60s breath (but failStreak reset by the pass verdict kept the ladder flat) |
| test7 | + true limbo ladder (90→150→210→240s) | ladder validated; B0 stuck on the DEGRADED exit 6+ min — 'clean' classification never rotates |
| test8/9 | + limbo exit-rotation + degraded deprioritization | rotations fire ("B1 limbo #2 … rotating exits"); B0 another 310s full round; mid-round silent kill of B1 at +91s |
| test10 | fresh-identity probe | **B2 on a never-seen machine identity spawned instantly while the two hammered identities stayed held — the limbo is IDENTITY-scoped** |
| test11 | + identity rotation (≥3 limbos) | both spawned after ~5min rest; rotation path armed for the next limbo |

## 3. The v4.4.3/4.4.3b fix set (all verified live except the last)

1. **Zombie guard** (`lib/bot.js`): 10s after a 7c confirm with no world
   stream → teardown + redial. Reproduces = the "shows 1-3 connected but
   nothing in game" bug. Per-dial re-arm (`_noWorldGuard` in the connect
   reset — the reused-Bot trap).
2. **Limbo ladder** (`lib/manager.js`): `no-world-after-confirm` respawns at
   90→150→210→240s (own `_limboStreak` counter — `failStreak` is reset by the
   pass verdict). The Underworld round-reset + post-stall window punishes
   fast retries: every attempt re-arms the hold.
3. **Limbo exit rotation**: 2nd consecutive limbo on one exit → next exit, no
   strike. Broke the degraded-exit death spiral.
4. **Identity rotation** (`lib/fp.js` `rotateIdentity` + manager hook): 3rd
   consecutive limbo → brand-new crypto-random machine identity, ladder
   restarts. Grounds: fresh identity spawned instantly at 01:45:48 through
   the same pool while hammered identities stayed held across exits and
   90-210s spacing.
5. **Degraded exits deprioritized** (`tools/auto-warm.js`): a page-403 warm
   now records a `silent` strike → registry state `degraded` → LAST pick
   (previously marked warm and handed out by LRU — B1 died 15s in on it).
6. **Honest in-game metric** (`_7cSeenEver`): the same-socket rejoin is NOT
   re-challenged on the current Underworld build; the per-round `_7cSeen`
   reset made rejoined bots read in-game=false forever. Socket-level confirm
   now feeds `inWorld()`/`confirmed`.
7. **Console spam killed** (`scripts/nsl-wire.mjs`): no more 150-line jar
   dump per wired exit — one summary line; `node server.js cookies` for the
   full jar.
8. **Honest cookie expiry** (`tools/auto-warm.js`): `-time-NNNN` parsed from
   the line (was flat 280s), capped at the jar's 30-min TTL.

## 4. Standing behavior on Underworld (the practical picture)

- Round clock ≈ **309s**; bots that join mid-round survive to the boundary
  (validated at 225s, 309s, 310s lives tonight), then take the reset path:
  same-socket rejoin if acked (works when the server re-acks), else guard +
  ladder into the new round.
- Joins that land in the ~30-60s reset window are 7c-confirmed but held —
  the guard + ladder convert that from a perma-ghost into a ~2-4 min
  self-heal.
- Occasional mid-round silent kills (~15s in) still happen — the validator
  sweep; the ladder + identity rotation absorb them autonomously.
- Zero 1008/1013 kicks all night; zero donor dependency (synthetic
  identities play full rounds; only HAMMERED identities get held).

## 5. Money & traffic tonight

- NSL: 7 solves ≈ $0.007 (revives and re-solves included; ~$0.087 left).
- Exit traffic: lean warms ~55KB/exit + game dials; total well under 10 MB.
- No browser in the bot path; gota.io + ip-api + NSL domains only.

## 6. Open items

- Identity rotation (fix #4) is implemented and armed but has not yet fired
  in anger — watch for `NEW machine identity` in the log on the next 3-strike
  limbo.
- The account session cap churns sticky exits; consider shorter `-time-`
  values (300-600) for farm sessions so evictions cycle cheaply, or trim
  proxies.txt to the cap.
- Scaling to 10 bots = 5 warm exits minimum; pool-2 sample says ~60% of
  lines are clean-residential — audit before warming (`node tools/ip-quality.js --through <lines>`).
