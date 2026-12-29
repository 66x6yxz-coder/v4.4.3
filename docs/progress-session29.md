# Session 29 — 2026-12-28 — the 19:11 bolt capture decoded: round clock measured, two theories closed

Input: the user's 2026-12-27 19:11 browser capture (fresh connect on bolt,
Self Feed, ends across a round reset). Parsed all 1658 frames
(`scripts/parse_capture_20261227.py`). User questions answered with live
evidence; **zero NSL / proxy spend needed.**

## 1. Bolt round length, measured from the user's own capture: 302.59 s

The `44 01` packet at reset (`44 01 00 80 40 84 8b 2b 7a 42`, 10 B) carries
the next round's end as a **unix-ms double at offset 2**:

- decoded: 1798395413512 ms = **19:16:53.512 Berlin**
- reset frame clock: 19:11:50.921
- **round = 302.59 s ≈ 5 min 2.6 s**

Cross-checks, all consistent:
- session 24 live verify (reset-verify-e2.log): boundary 08:31:41.6 with full
  countdown, next minute-warnings 08:32:41 / 08:33:41 / 08:34:41 → next
  boundary ~08:36:41 = **exactly 300 s later**.
- 2026-12-16 captures: reset cadence ~300 s, fixed wall-clock phase (:41).
- 44-at-connect has flag 00 + 9 zero bytes (`44 00×9`) — same packet type,
  "no timer set" flavor (see capture-2026-12-16.md "pid ALL-ZERO").

**Correction:** session 28's "rounds are ~108–115 s on Bolt :1503" was a
misreading of this same 300 s clock — B0's marker at +232 s simply means it
spawned 68 s after a boundary. README v4.3.2 rows updated this session.

**So the "~110 s deaths" = time-from-join-to-next-boundary**, where a wave of
bots launched at the same phase dies together at the boundary and lifetimes
cluster at the wave phase. NOT a kick, NOT firebase, NOT the keepalive. Our
bots have crossed boundaries live: B0 marker +232 s → same-socket rejoin →
alive again in 600 ms; reset-verify-e2: 102 s + 207 s ≈ 310 s on one dial.

## 2. The "two websockets" theory — closed

- Lone text `0` every ~45 s = **Firebase JS SDK keepalive** on the SITE's
  firebase RTDB socket: `WebSocketConnection` does
  `if (this.mySock) { this.sendString_('0'); } this.resetKeepAlive();`
  (packages/database/src/realtime/WebSocketConnection.ts). Every real browser
  client sends it automatically. It never touches the game socket, and the
  game socket speaks binary only — the two never mix.
- The deobfuscated game bundle (main.readable.js) contains **zero firebase
  references** — the firebase socket belongs to the site layer
  (accounts/presence), on a different host the game server cannot see.
- **Disproof by our own fleet:** our bots have never opened a firebase
  socket, and they stayed connected 232 s / 310 s — past any ~110 s gate.
  A presence-gated reaper would have cut them at ~110 s. It doesn't exist.
- Presence record in the capture: written **join+3.4 s**
  (timestamp 19:11:37.615 Berlin: gamemode/id/name/server/ONLINE), pushed to
  the browser's firebase socket at +6.2 s. Site bookkeeping, not a game gate.
- "Just sending 0 won't suffice" — correct in the abstract (you'd need the
  whole stack: handshake, auth, presence put, onDisconnect), but moot: no
  evidence the game server cares. **No NSL spend on firebase emulation.**

## 3. New TX opcode observed at reset: `dd`

- `dd 73 00 63 00 … 65 00 00 00` (19 B) = **0xdd + "scrookie" UTF-16LE +
  terminator**, sent by the real client in the same millisecond as the
  post-reset `00+name` respawn (19:11:50.974).
- Not in our OP table; not in the deobfuscated bundle (the "0x221" hit in
  main.readable.js is a camlan constant-table coincidence). It is built in
  the wasm/glue we haven't cracked.
- Wire semantics unknown; context (sent right after respawn, names the
  player the d2 stream was already tracking) suggests a per-player re-link
  (watch / follow / feed target) restored after reset. **Non-blocking**:
  our bots rejoined resets without it and stayed alive.

## 4. Reset sequence from this capture (T-0 = 19:11:50.921)

1. countdown 46 texts: 15 s @40.404, 10 s @40.976, 5/4/3/2/1 s @45.921→49.921
   (last five exactly 1.000 s apart)
2. T-0 same ms: `44 01` (next end 19:16:53.512) + 46 "Resetting Server..."
3. +52 ms: `02 02` removal — players b3 08 (2227) + b2 08 (2226) + five cells
4. +53 ms: client OUT `00+name "asf"` — **client auto-respawn, same socket**
5. same ms: client OUT `dd` + "scrookie" (§3)
6. +100 ms: fresh world 87 B (scrookie + your new cell fc c8), stream resumes
7. capture ends 19:11:57.320, still streaming — **no reconnect anywhere**

The real client's post-reset behavior is exactly what v4.3.x mirrors
(same-socket `00+name`). Note this capture's client used the **pre-roll
stat-68 profile** (`68 96 00`, order 7e → 7c → 68) — both profiles exist in
the wild; bot knobs (`handshake.stat68Byte/stat68Order`) cover either.

## 5. One warm proxy → 2 bots: confirmed (no new spend)

Already live-verified 2026-12-27 (session 28): server enforces **~2 sessions
per exit IP**; 4 warm exits × botsPerProxy 2 = 8 dials, 2 per exit, zero
pileup (v4.3.2 dial claims); home IP also spawns twice. A 3rd bot on the same
exit gets stonewalled (challenge-timeout) — 2 is the cap, don't exceed it.
If you run a pre-v4.3.2 build, upgrade: the old initial-wave pileup burned
its own best exit with 15 strikes.

## 6. What would reopen the kick theory (and cost)

If a **warm-exit bot dies at ~110 s on a MAIN server (1 h rounds)** — we have
never logged that; all fleet deaths are bolt boundaries, mid-round
IP-reputation cuts, 1008 identity sweeps (+~33 s), or room teardowns. One
pinned main-server run (1–2 solves) would capture it if real. Otherwise keep
the NSL budget for production spawns.
