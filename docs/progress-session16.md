# Session 16 — 2026-12-23: the proxy is EXONERATED (controlled experiments)

## Setup
User ran `node server.js test --proxy 0 --target=chrome131` on their DE machine
with the pinned geekproxy DE pool-2 fast session (`de01k7qz2m`).
Full handshake OK: TLS chrome131 ✓, join ✓, 7A solved ✓, 7B/e2/7d/7e/68 ✓,
7c confirm ✓, world started, leaderboard (empty), then world silence →
watchdog "stalled" at +7.5s. Looks exactly like the 12-21 silent-kill.

## Controlled experiments (run from the HK sandbox, same DE exit, same FR server)

| # | run | client vantage | input | result |
|---|-----|----------------|-------|--------|
| 1 | user's run | DE, via geekproxy DE exit (2.242.195.58 O2 Berlin) | none | stall, died 7502ms alive |
| 2 | repro | HK, same DE exit via proxy | none | stall, died **7502ms** alive |
| 3 | control | HK, DIRECT (no proxy) | none | stall, died **7502ms** alive |
| 4 | control 2 | HK, DIRECT | none | stall, died **7501ms** alive |
| 5 | moving bot | HK, DE exit | synthetic 0x10 25Hz from +2.2s | stall, died **7502ms** alive |

Notes:
- "died after 7502ms alive" is watchdog arithmetic (lastWorld + 6.5-8s tick
  phase), not a server timer — the constant value is an artifact.
- World stream always stops ~1-3s after the first 0x02 frame, in EVERY run.
- Leaderboard `31 000000 00` (empty) in every run — room appears playerless.
- After a stall, the immediate re-dial gets ghosted (no 7A in 5s) — the known
  ~50s session-ghost window, reproducible from any IP.
- Server never closes the WS; it just stops streaming.

## Conclusions
1. **NOT the proxy.** Direct and proxied die identically, at the same tick.
   Exit IP, gateway path, RTT profile, TLS identity — all irrelevant to this.
2. **NOT client-location RTT fingerprinting.** DE and HK clients, ~300ms apart
   in latency, die at the same server-side moment.
3. **NOT idle silence.** The moving-bot run (25Hz 0x10, anchor ±300 world
   coords) still got zero world frames after +3s — the server is not
   simulating our cell even while we steer it.
4. Working hypothesis: the server accepts the auth (7c confirm) but refuses
   the actual SPAWN. Candidates, in order of suspicion:
   - post-spawn protocol deltas vs the real client (see capture doc:
     "kick differential is d9 + pre-auth mouse"; also the play client's 0x10
     starts +3ms after join at ~25Hz — we send ONE camera frame)
   - the e2 version-proof content for this server build (camlan profile)
   - something in the 7d fingerprint (per-session fields vs captured ranges)
   Counter-evidence to "pre-auth mouse": Play1/Play3 no-mouse captures went
   TX-silent and did not die. Needs a controlled A/B next session.

## Diagnostic additions in this build (test command only)
- `node server.js test ...` now sets `syntheticInput: true` — the mouse loop
  sends a slow circular 0x10 wander around the spawn anchor when no real
  input is fresh. Scoped to `cfg.testMode && cfg.syntheticInput`; normal
  farm operation stays relay-only. Revert-able by deleting the block in
  `_startLoops()` (bot.js, "DIAGNOSTIC (2026-12-23)" comment).

## Gateway correction (measured 2026-12-23)
`rst.geekproxy.net` → CNAME `proxy.proxyserverone.com` → `eu-fallback…` →
`proxy-eu.proxyserverone.com` = 203.17.244.53 (Amsterdam) / 203.23.179.183
(Frankfurt), both AS137409 GSL Networks. The earlier "Singapore gateway"
reading is obsolete (geo-DNS/fallback variant). DE→gateway→DE-exit→FR-server
is a ~1-2 hop EU path, not a 400ms-around-the-planet path.
