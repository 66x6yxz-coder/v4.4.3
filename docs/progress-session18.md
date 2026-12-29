# Session 18 — 2026-12-24: the engine boot chain closed (fonts decoded); e5 = first-ping RTT, PROVEN

Inputs (user upload):
- `0463881d.ttf` 844,233B — `fonts/0463881d.ttf` as saved from DevTools (data-URI text)
- `8JJz0Dr2.ttf` 741,309B — `fonts/8JJz0Dr2.ttf` (same wrapper)
- `gota-crypto-bible (1).md` — the consolidated handshake crack (sessions 1–6 + live proofs)

## 1. The two "fonts" decoded

Both are **ASCII data-URI files** — `data:application/octet-stream;base64,<b64>` —
not fonts, not encrypted. Decode = strip prefix + atob. (This is what
`crypto.b75iW` does as its first stage; `qa1RB` is the shielded Worker fetch.)

| file | decoded | role (corrected vs the 12-23 analysis) |
|---|---|---|
| `fonts/0463881d.ttf` | 633,145B esbuild CJS bundle | **PixiJS v8 renderer** (exports Assets/Container/Sprite/ParticleContainer/autoDetectRenderer…). Passed to the glue as arg 1 (`__8omtn4`) via `b75iW(n).exports`. NOT the wasm. |
| `fonts/8JJz0Dr2.ttf` | 555,952B obfuscator.io JS | **the game glue** — the arrow-function body the shield compiles with `qe("(a,b,c)=>{" + r + "}")` and calls with (pixi, iframeWindow, mainWindow). |

**The shield's bootstrap picture was wrong about #1** ("decrypted into the WASM
module"). The actual chain, from the deobfuscated glue itself:

```
shield:  qa1RB(fonts/0463881d.ttf) + qa1RB(fonts/8JJz0Dr2.ttf)
         -> qe("(pixi, iframeWin, win) => {" + glue + "}")(b75iW(0463881d).exports, T, window)
glue:    wr = crypto.qa1RB; wG = crypto.JfInE; wU = crypto.b75iW
         aS = atob("Zm9udHMvMjc2MGIyYjkudHRm") = "fonts/2760b2b9.ttf"
         wr(aS).then(async IF => {
           const Ih = wU(IF, true), ID = Object.create(null);
           await Ih.exports(ID);          // CJS eval
           const IK = ID.X8B;             // the ENGINE wrapper class
           sy = Ic => new IK(Ic, H0);     // engine = new X8B(connection, imports)
         })
         … sj = sy(dr)                    // dr = the Hl connection object
```

So there is a **THIRD fake-font: `fonts/2760b2b9.ttf`** — the engine loader
that defines `X8B`, builds the wasm import object, and instantiates
`000db29a` (which we already have as a raw wasm binary — presumably fetched
by that module as `fonts/000db29a.ttf`). **We do not have 2760b2b9 — it is
the one remaining file.** (It was in the user's 22-file list earlier but did
not survive into upload/ this session.)

## 2. The glue, folded

`docs/deob/font-8JJz0Dr2.folded.js` (670KB, 7,152 string callsites folded;
rotation checksum verified = 0x5939c). Tool: `scripts/deob/fold-glue.js`
(sandbox H/O + rotation, babel AST, transitive alias resolver `const X = Y`
chains). ~24 callsites left as deep-local aliases — readable manually.

Architecture extracted (see `glue-H0-bridge.js` for the full dump):

- **One TX funnel**: `Hl.D5K(frame) { this.e3 && this.xy.send(frame) }` — and
  the string `"D5K"` sits in the WASM data section (plain, next to the base36
  alphabet): the engine sends by calling the connection's D5K **by name**.
  The glue never builds protocol frames — everything TX is wasm-built.
- **RX**: `Vn(data) -> sj.yVO(new Uint8Array(data))` — every frame goes to
  the engine. `"message"`, `"open"`, `"close"` listeners via `this.sF`.
- **The engine bridge H0** (44 callbacks, keys are 2–3 char names — the
  wasm import surface renamed by X8B): player-list/leaderboard/chat/party/
  scrimmage UI callbacks, `Px` = "Client validation warning (code N)",
  `ph` = split action dispatch, `Bp` = per-player multibox status array
  `[connected, partyTag, idle>400ms]`, `phf` = auth-failure handling, and:
  - **`Lf3`** — the ping display callback (see §3)
- **Connection boot (open)**: `HG() { e3 = true; …; sg(ia3); sj.__K();
  this.bx(); … }` — `bx()` = `dG = performance.now(); sj.Lf3()` — i.e. the
  glue stamps the ping clock and tells the engine to send 47. Repeats every
  30s (`Ak(bx, 0x7530)`). The 47 at +0ms in both captures = this call.
- **Join**: `zc() -> sj.nt($("#name-box").val(), cSilentLogin)` — the engine
  owns the 00+name frame; the spawn flow (B_/L8/et/kA/KF) is all UI→engine
  method calls. Socket: `new wG("wss://…")` (the shield's invisible WS).
- **Render loop**: requestAnimationFrame or a MessageChannel port loop
  (`cUncapFPS`); `sh(now, dt)` = the per-frame game update; the HUD FPS
  writer `dm.Kq` = `#pFps span` is fed ONLY by the render ticker
  (`dm.Kq(round(frames * (1000 / elapsedMs)))` — a genuine FPS counter).

## 3. e5 byte3 = the FIRST PING'S RTT — proven (the "FPS" theory is dead)

The chain, from the folded glue:

```
open   -> bx(): dG = w9.now(); sj.Lf3()     // 47 goes out in the connect burst
◀47    -> engine calls H0.Lf3():
            IF = w9.now() - dG;              // RTT of ping #1
            if (!dr.W0) { sj.bEY(IF); dr.W0 = true }   // FIRST pong only -> bEY(RTT)
            dm.FX.textContent = IF + "ms"    // #pPing HUD writer
```

Cross-check vs both 2026-12-16 captures (the only complete TX logs):

| capture | 47 sent | ◀47 ack | ▶e5 | e5 byte3 |
|---|---|---|---|---|
| spectate 03:26 | +0ms | +40ms | +41ms | **0x29 = 41** |
| play 18:33 | +0ms | +42ms | +42ms | **0x2a = 42** |

byte3 == the exact open→ack delta in both. The e5 is pong-coupled (+0–1ms
after the ◀47), not tick-coupled — an FPS-polled value would not be locked to
the pong arrival. (`dm.Kq`/#pFps exists but never bridges into the engine's
e5 path; the only Kq call site is the render ticker.)

The 2026-12-23 session-17 "e5Style: fps" switch is reverted:
`lib/packets.js` `e5Packet('rtt', rtt)` now sends the **honest measured
first-ping RTT** (open→ack-47), u8-saturated at 255, no observed-band clamp
(a real client on a 92ms route sent 0x5c — a real 200ms route would send 200).
`lib/bot.js` stamps `_firstPingAt` when the connect-burst 47 goes out, computes
`_pingRttMs` on the first ◀47, feeds `_sendE5()`. Config switched to
`e5Style: "rtt"`. Offline demo (fake-server) validates: `▶e5 rtt (first-ping
rtt=103ms)` → `e5 08 3c 67 …` — the real client's exact behavior.

The crypto-bible's original one-liner was right all along: *"0xe5
client-stat (rtt) — don't fake it, measure it."*

## 4. The new WASM's data layer (000db29a)

- Data: 40 segments, mem 0x100000–0x104000. Base36 alphabet @0x1007c8,
  e2 key @0x1008ac (the `30bc43fb…` key already in crypto.js ✓).
- **7e template block @0x100020**: `[len][bytes…][0xC0]` entries —
  `v`, `|t`, `|f`, `|s`, `|p`, `|q`, `|r`, `d`, `x`, `@`, `/`, `2`,
  `v:`, `|h:`, `|f:`, `|s:`, `|p:`, `|q:`, `|r:`, `r:`, `~`, `:`, `.`, `#`.
  **Byte-identical format to the pre-roll build** — the 7e wire format did
  not change in the Dec-20 roll (consistent with the 12-16 captures being
  post-format and all checks passing).
- **XOR-0xDA string layer** (new offset map, all strings): the fingerprint
  collector's API list — `connection effectiveType`, `languages userAgent
  hardwareConcurrency deviceMemory maxTouchPoints screen … devicePixelRatio
  cookieEnabled doNotTrack`, WebGL `UNMASKED_VENDOR/RENDERER`, font-probe
  canvas (`measureText`, 20-font list, `16px "Arial"`), `OfflineAudioContext
  createOscillator … getChannelData` (audio fp), `indexedDB
  firebaseLocalStorageDb`, tz via `DateTimeFormat resolvedOptions`, plus
  anti-bot markers (`callPhantom __selenium_unwrapped $cdc_… webdriver
  __nightmare`) and **window hook markers**: `__GOTA_CREATE_WEBSOCKET__`,
  `__GOTA_CREATE_REALM_WEBSOCKET__`, `__GOTA_LOCAL_COMPATIBILITY_MODULES__`,
  `__GOTA_COMPATIBILITY_ASSETS__`, `__GOTA_SERVER_DIRECTORY_PAYLOAD__`,
  `gotaCompatibilityManifest`, `__FISEN_U__ __FISEN_WM__ __FISEN_T__`,
  `__SIGMALLY_CREATE_WEBSOCKET__ __SIGMALLY_SERVERS__`,
  `sigmallyHotPathWasmUrl` (the engine detects OTHER bots' userscripts on
  window!). `checksumRef` literal @0x1007a1.
- `"D5K"` plain in data — engine→glue send-method binding by name.

## 5. Where the kick differential actually stands

Reconciling session 14/15 (recovered from the crypto bible's era) with 16/17:

- **2026-12-22 (session 14): the bot WORKED from the home residential IP,
  twice** — post-Dec-20-roll, v3.4.5: world streamed 10.8s+ until ^C, bot ON
  the leaderboard. n=2.
- Every hosting/CDN/datacenter exit (4 proxies + the HK sandbox + the DE
  proxy exit) gets ◀7c then a silent ghost or a late 1008. Same bytes,
  same timing — the only variable is the exit IP class.
- The 2026-12-23 "stall" experiments (sessions 16/17) all ran from
  datacenter-class vantage points — the class that session 14 already showed
  dies post-7c. The "value verdict on shield-derived fields" reading of the
  stall was an inference made without the 12-22 residential evidence in view.

**Current best model: the protocol is fully correct (live-proven), and the
remaining wall is IP reputation/class.** e5 is now honestly measured too.
Next verification: re-run `node server.js test --direct` (or `--tunnel`) from
the home IP — if it still lands on the leaderboard, the client-side work is
done and the only open problem is acquiring clean (residential-class) exits
at scale; if it now stalls, the post-roll server added something we haven't
seen and the next step is the missing `fonts/2760b2b9.ttf` (engine loader)
to read the exact e2/7d/7e/e5/d9 builders of THIS build.

## 6. Files

- `docs/deob/font-0463881d.decoded.js` — Pixi bundle (plain JS)
- `docs/deob/font-8JJz0Dr2.decoded.js` / `font-8JJz0Dr2.folded.js` — glue raw/folded
- `docs/deob/glue-H0-bridge.js` — the 44-callback engine bridge, extracted
- `docs/deob/wasm-000db29a.memdump.bin` — 2MB memory image of the data section
- `scripts/deob/fold-glue.js`, `dump-h0.js`, `wasm-data.js`, `search-fp.js`,
  `explore-glue.js`, `find-methods.js` — the toolchain
- `lib/packets.js` / `lib/bot.js` — the e5 RTT fix (v3.4.7)
- `config.json` — `e5Style: "rtt"` (was "fps")

## 7. Open items

- [ ] **User: upload `fonts/2760b2b9.ttf`** (DevTools → Network → save, like
      the other two). It is the ONLY missing client file. With it: the wasm
      import map (which import is send/mouse/FPS poll), the X8B engine class,
      and full future-proofing for the next build roll.
- [ ] Re-run the residential test (`--direct` / `--tunnel` from home) with the
      honest-e5 build — confirm leaderboard presence still reproduces.
- [ ] If residential still works: the project's open problem is exit IPs
      (session 15's port-filtered provider is a dead end; need a provider
      that allows non-web destination ports, or accept farm-size 1 via
      tunnel/home).
- [ ] d9 remains default OFF (post-roll plain clients don't send it; the
      pre-roll 12-16 play capture that did is a different build's behavior).
