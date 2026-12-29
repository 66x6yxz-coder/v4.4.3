# Session 22 — the netlog census verdict + the warm is proven causal (2026-12-26)

## The netlog census (mainAllThirdRun.json) — what a real boot actually is

Full-packet ground truth of a genuine Chrome boot → game join (29MB netlog, 2026-12-26):

| # | step | evidence |
|---|------|----------|
| 1 | CF challenge on `https://gota.io/camlan/` → `cf_clearance` | 6 requests to challenges.cloudflare.com, 2 clearance cookies set |
| 2 | camlan page (53KB) + ~115 JS/CSS/font/emote assets | gota.io hosts, 575KB |
| 3 | `GET accounts.gota.io/api/v2/utilities/servers` | ONE request, 629B, CORS, cached. **The only accounts.gota.io traffic in the whole boot** |
| 4 | `wss://gota-io.firebaseio.com/.ws?v=5&p=1:570450309042:web:380ab6c94d44de2f` | **UNAUTHENTICATED** — no `auth=` token, no Cookie; 2 TX + 4 RX frames in 0.1s (public /game config read) |
| 5 | `wss://212-245-254-51-ip.gota.io:1501/` game WS | Cookie: `cf_clearance` only; Host/Origin/`permessage-deflate`; **no Sec-Fetch, no sec-ch-ua** |

**There is NO Firebase guest-auth flow.** Zero identitytoolkit / securetoken /
firebaseappinstallations requests. No token is minted, nothing IP-bound is ever written
client-side; the only cookies set are `cf_clearance` + `__cf_ob` (no 1-month session cookie —
what the user saw in the browser was cf_clearance's ~30d browser-side expiry). accounts.gota.io
is the server-list API (plus login endpoints used only on actual login). The browser was
logged in — its JWT lives in localStorage from an old login and rides the 0x65 game frame, not
the boot.

Boot traffic total: 13 hosts, ~2.3MB — and **clean of ads** in this capture.

## The A/B experiments (all server Anubis :1504, all NSL cookies, all bot protocol identical)

| run | exit (geekproxy sticky) | warm? | result |
|-----|--------------------------|-------|--------|
| A (wboot1) | Telefonica Essen 2.212.77.146 — IP stable through solve→warm→join | YES (page+4 assets+servers; RTDB errored) | **joined, 2,097 world frames, ALIVE at +109s when my 170s timeout killed the process** |
| B (wboot2) | rolled mid-warm: Vodafone Stuttgart → Telefonica Hamburg | applied to the WRONG IP (rolled) | joined fully, ghosted at **9.0s** |
| D (wboot3) | Vodafone 92.208.158.241 — IP stable, solve→wire→join only | **NO (control)** | joined fully (7A→7c, leaderboard), ghosted at **7.5s** |
| E (wboot4) | Vodafone Frankfurt 92.209.189.46 — IP stable | YES | (see verdict block — long window) |

Conclusion: **the boot-warm is the causal ingredient**, and the trust is **IP-keyed**
(run B: warm on IP X + join from IP Y = ghost; warm and join on the same IP = survive).
cf_clearance rides along but does not itself pass the wall (control D proved it again).
The bot survives stationary (no mouse) as a guest (f:0) — no account JWT required.

Mechanism (best fit): the gota origin marks IPs that recently completed a browser-like boot
(page + assets + servers API through the CF front) and ghosts unknowns after a ~4–10s grace.
This is exactly what session-21's chromium-through-pxfwd accident demonstrated, now
reproduced **without any browser**: `tools/boot-warm.js` (~290KB of scripted traffic,
impersonated chrome ClientHello, the solver's exact UA + cookie).

Empirical wrinkles:
- A fresh NSL clearance sometimes 403-challenges when first presented from curl-impersonate
  at cookie-age <60s, and clears a minute or two later on the same identity — boot-warm
  retries 3× with 20s gaps.
- geekproxy sticky sessions occasionally ROLL mid-chain (twice today). warm-chain.sh
  re-verifies the IP at each stage and redoes solve+warm on the new IP.
- The RTDB socket step fails through geekproxy (ws-over-socks5) — **harmless**: the longest
  run had it fail. Skip-able with --no-rtdb.
- curl-impersonate's fingerprint hints (sec-ch-ua "macOS") disagree with the solver UA
  ("Windows") — boot-warm aligns the client-hint trio to the UA to avoid the tell.

## New tooling

- `tools/boot-warm.js` — headless boot warm-up (page+assets+servers+RTDB through the exit,
  jar-driven identity). `--proxy <idx|url> [--assets N] [--full] [--no-rtdb]`.
- `scripts/warm-chain.sh` (sandbox) — roll-guarded full chain: probe → NSL solve → re-probe
  → wire → warm → re-probe → join → verdict. `NOWARM=1` for control runs.
- Kit v350 (`download/gota-cf-kit-v350.zip`): portable `scripts/nsl-solve.mjs` (no absolute
  paths; accepts bare sid word), portable `scripts/nsl-wire.mjs`, boot-warm, RECIPE.md.

## Session-lifespan runs (server Anubis :1504, exit Vodafone Frankfurt 92.209.189.46)

- warm→join (cookie 60s old at dial): **166.5s alive** (2,083 frames), natural stall.
- respawn with a 240s-old cookie: joined, **7.5s** ghost.
- fresh solve 6.5 min after the warm, NO re-warm (cookie <60s): **63.0s alive** —
  **the IP mark persists ≥7 min**; only the cookie staled.
- respawn of that with a 2-min cookie: 7.5s again.

Model that fits every run today: **the warm marks the IP (persists minutes-to-hours),
and every join needs a fresh (<~2 min) clearance to receive a long session.** Both are
required: warm without fresh cookie = short session; fresh cookie without warm = 7.5s
ghost (control D); fresh cookie on a rolled, unwarmed IP = 9s (run B). The origin appears
to cull idle guest sessions at ~1–3 min regardless (the user's own browser plays 5.5+ min
with continuous mouse + an account JWT) — the respawn loop covers it: re-solve + re-join
re-enters immediately with no soft-ban. Long-session extension levers left to try: mouse
input via the hub, the 0x65 account JWT.

## What's still open

- Multiple bots per warmed exit (session-21 suggests 2 do).
- The minimal warm subset (page-only vs page+assets+servers) — the full warm is ~290KB.
- Mark decay horizon beyond 7 min (re-warm per join is cheap anyway).
- Idle-cull reversal (mouse driver / account JWT) — optional, respawn loop suffices for now.
