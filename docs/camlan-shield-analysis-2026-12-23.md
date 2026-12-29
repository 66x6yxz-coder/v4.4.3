# Camlan client source analysis — 2026-12-23 ("the shield")

Inputs (user upload, hashes):
- `jquery.min.js` 175,468B `43dc5222…` — **jQuery 4.1.0 (35.6KB) with a 140KB VM-protected
  payload spliced into the middle of jQuery's event section** (starts at byte 35,603,
  ends at 96,510; jQuery continues after it).
- `main.js` 73,465B `1aa27458…` — obfuscator.io (RC4 string array). Menu/UI layer only.
- `camlan2.txt` 53,266B — the page HTML ("Camlan Build").
- `000db29a` 224,422B — **valid WebAssembly module, Rust-compiled** (the engine).
- `camlan3.txt` — `refreshMenuAdSlot()` (ad refresh call, irrelevant).

Deobfuscated artifacts checked in under `docs/deob/`:
- `camlan-shield.decoded.js` — the jQuery-embedded payload, fully string-decoded
- `main.readable.js` — main.js with the RC4 string array folded
- `wasm-000db29a.txt` — WASM sections/imports/exports/data strings
- `me-strings.json` — the payload's namespace key tables

Working toolchain (not checked in): `/home/z/my-project/scripts/deob/`
(`blob-toolkit.js`, `blob-transform.js`, `fold-strings.js`, `wasm-inspect.js`, …).

## TL;DR — what the new client actually is

The camlan build ships a **client-integrity shield** glued inside jQuery. It builds a
hidden iframe, harvests *pristine* (unhookable) JS natives from it, computes a
multiplicative **trust score**, exposes a private API on `window.crypto` + `window`
for the game engine, fetches two fake-`.ttf` payloads with a shielded Worker fetch,
decrypts one into a WASM module and uses the other as the JS glue, then boots the
Rust/WASM engine (`000db29a`). The engine talks to the server through a WebSocket
subclass that **page-level hooks cannot see**, and everything the engine sends is
computed inside WASM from shield-provided state.

This is the Dec-20+ client change that grew the browser 7d from 557→567B, and it is
the framework inside which the still-undecoded fingerprint fields
(`checksumRef`, `b2`, 7e `h/p/q/r`, e2 digest) are computed. The bot reproduces the
*wire shape* of these frames but not their *values* — consistent with the
auth-then-silent-stall kill we keep reproducing.

## The shield, layer by layer

### 1. Obfuscation scheme (why nothing grepped)
- Whole payload is one async IIFE, 32 top-level statements.
- Two custom decoders: `Me(seed,off,len)` (95-char alphabet `Je`, keystream
  `e = e + 2654435769` — Knuth's constant) for namespace key names, and a base-91
  bit-packer (`alphabet.indexOf`, `u += f*91`, varint bits) for everything else.
  The big string `t` (5,523 chars) is the encoded string pool; every decoder variant
  has its **own 91-char alphabet**, often redefined per VM case.
- 15 sum-dispatch state machines (`while((s=Pe(state))!==EXIT)switch(s){…}`) where
  `Pe` = sum of a 20–27 element state array; cases mutate 8–11 indices per step.
- Plain XOR helper `v(key, [bytes])` for short strings.
- Anti-tamper: ~20 `debugger;` probes, 10 `while(<truthy>){}` / `for(;;){}` infinite
  traps, and **domain locks** — repeated
  `if (!new RegExp("https://gota.io/camlan").test(location.href)) { for(;;) {} }`.
  The sandbox runs died exactly here (VM state machine spins when a check fails —
  the state array never mutates, so no case label matches).

### 2. Pristine-context harvest (statement ~22)
Hidden `iframe` (style.display="none", appended into `.popup-container` or body) →
`contentWindow` → pristine references kept by the shield:

`Reflect.apply`, `Object.defineProperty/freeze/getOwnPropertyDescriptor/getPrototypeOf`,
`Function.prototype.toString`, `RegExp.prototype.test`,
`Document/Node/EventTarget.prototype` (createElement, appendChild, removeChild,
textContent get/set, addEventListener, removeEventListener), `Event.preventDefault`,
`MessageEvent`, `CloseEvent`, `WebSocket`, plus copies of
`Object, Reflect, Function, FinalizationRegistry, Proxy, Symbol` (stored in `Te`,
names CSV'd into `ke`).
- `L(fn)` = "is native?" check: `RegExp.test(Function.prototype.toString(fn))`
  against `\[native code\]\s*\}\s*$`.
- `J` = a *trusted* `toString` (pristine one if it self-reports native).

### 3. The trust score (this is the anti-bot verdict)
```
fe = B * L(Q) * _ * Y * ce()
```
- `B`  = (iframe Object !== main Object) ? 0 : 1  — window-proxy/VM detection
- `L(Q)` = contentWindow getter looks native
- `_` = main-window `Function` constructor looks native (userscript hook check!)
- `Y` = statement-21 integrity chain: `(envCheck) * M(z,P) * M(Z,v(k,bytes)) * …`
  — a product of ~10 comparisons of XOR-decoded constants vs live values
  (self-integrity of the blob string `t` + environment)
- `ce()` = FinalizationRegistry/prototype/ownKeys integrity sweep

`window.<ixSJE>` is defined as a getter: `get: () => fe *= ce()` — every read
re-multiplies by the integrity sweep; **one failed check ever after ⇒ permanently 0**.
`fe` is also force-zeroed when an **untrusted event** (`isTrusted === false`) flows
through the instrumented DOM paths (below). A userscript-driven page fails `_`
(Function patched) immediately — score 0.

### 4. The private engine API (installed on `window.crypto` + `window`)
Key names are literal in the payload:
| API | what it is |
|---|---|
| `crypto.qa1RB(url, method='text')` | **shielded fetch**: normalizes `new URL(url, location.href)`, promise-caches per `(url,method)` in a `Map`, does the actual fetch inside a **Worker built from a Blob** (`Ze` source: `t.fetch(g).then(t=>t[`${_}`]())` → postMessage), so page-level `fetch` hooks, devtools, and service workers never see engine asset loads. |
| `crypto.JfInE` | getter → `Se`, the shield's **WebSocket class** (below). |
| `crypto.b75iW(bytes)` | decryptor — turns fake-font #1 into a WASM module; the engine call uses `.exports`. |
| `window.ixSJE` | the trust-score getter (`fe *= ce()`). |
| `window.bt7LW` | setter → stores the engine's handle (`ze`). |

### 5. `Se extends WebSocket` — the invisible socket
`class Se extends <iframe-pristine WebSocket>`:
- constructor normalizes the URL; **one live socket per URL** — a second `new Se(url)`
  returns a stub object (only `.url`), so duplicate connections are impossible.
- registers real close-cleanup via pristine `addEventListener('close', …)`.
- defines **own-instance** `send`, `close`, `addEventListener`, `removeEventListener`
  that forward through `Reflect.apply` to the *iframe's* prototype methods.

⇒ Patching `window.WebSocket.prototype.send` (or even the iframe realm's prototype)
sees **nothing**: the instances' own properties shadow everything. This is why the
userscript relay needs its nested-realm L5 hooks, and why any future instrumentation
must race the iframe creation (e.g. hook `Node.prototype.appendChild` in the top realm
*before* DOMContentLoaded and reach into `contentWindow` synchronously).

### 6. Engine bootstrap (the two "fonts") — CORRECTED 2026-12-24 (fonts decoded)
```
Promise.all([crypto.qa1RB("fonts/0463881d.ttf"),
             crypto.qa1RB("fonts/8JJz0Dr2.ttf")]).then(([n, r]) =>
  qe("(__8omtn4,__u8qahb,__xkhx0c)=>{" + r + "\n}")
    (crypto.b75iW(n).exports, T /*iframe window*/, window))
```
- Both files are **data-URI text** (`data:application/octet-stream;base64,…`),
  NOT encrypted and NOT fonts — b75iW's first stage is just prefix-strip +
  atob (see progress-session18.md).
- **0463881d decodes to 633KB of esbuild CJS = PixiJS v8** (the renderer) —
  the "decrypted into the WASM module" guess was wrong. Arg 1 (`__8omtn4`)
  is the Pixi API.
- **8JJz0Dr2 decodes to the GAME GLUE (556KB obfuscator.io JS)** — folded to
  `docs/deob/font-8JJz0Dr2.folded.js`. It fetches a **THIRD fake-font**,
  `fonts/2760b2b9.ttf` (URL hidden as `atob("Zm9udHMvMjc2MGIyYjkudHRm")`),
  runs it through b75iW as a CJS module, and takes `ID.X8B` — the ENGINE
  wrapper class. `sj = new X8B(connection, H0)` where H0 is a 44-callback
  import bridge (leaderboard/chat/party/ping/…). The wasm (`000db29a`) is
  instantiated inside that module — ⚠️ **2760b2b9.ttf is still missing.**
- The glue's TX funnel is `connection.D5K(frame)` and the literal "D5K" is
  in the wasm data — the engine binds the send method BY NAME. The glue
  itself never builds a protocol frame; everything TX is wasm-built.
- e5 byte3 = the first ping's RTT (proven from the glue's Lf3/bEY chain +
  both captures' timing — see progress-session18.md §3); the earlier "engine
  reads #pFps" FPS theory in this doc's §"kick differential" is retired.

### 7. DOM wiring (DOMContentLoaded handler)
- Renames HUD spans: `#pId span`→`id=playerId`, `#pScore`→`playerScore`,
  `#pFps`→`playerFps`, `#pPing`→`playerPing`, `#pCells`→`playerCells`.
- Wraps `getElementById`, `querySelector`, `querySelectorAll` on
  `Document.prototype` and `Element.prototype` with the qe instrumented versions
  (trust-event tracking + integrity).
- So the **engine reads the HUD values through the wrapped getters** — the menu
  (main.js) writes ID/FPS/ping/cells/score into those spans; the engine consumes
  them. main.js itself never touches `crypto.*` or any socket: it is pure UI.

### 8. The WASM engine (`000db29a`)
- Rust→WASM (rust panic/fmt strings throughout), 58 imports all under module `a`
  with 1–2 char names (`a.a`…`a.da` — the glue's callback table), 49 exports
  (`ea` memory, funcs `fa`…`_a`, globals `Ra/Sa`), 207KB of code, 15KB data.
- Data-section alphabets worth noting:
  - `00123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ` — base36 (the 7B/7e/mx hash alphabet)
  - `tQTJxyvbPAju5QiHu3CXdEgQCalaPJg1sVvGIeJboZLnxEfDOU9IPxapWsvlRhkqPxdObgLf3t8trPiNQHqnQphfzfLsF1a2GqT…`
    — a custom ~90-char alphabet (prime suspect for the 7e `h/p/q/r` / `checksumRef`
    / `b2` encodings)
  - `XxYuo1EKOTDgKYntcBNZVdLmeJGWMHjcrqpqr`, `YK/7B=`, `1R123456789abcdef`
- Matching the import table to the glue (once we have font2) will pin down exactly
  which import is "send frame X" and where the e2/7d/7e/d9 bytes are built.

## What this says about the kick differential

1. **The stall is a value verdict, not a shape verdict.** The bot's frames are
   shape-correct (7B/e2/7d/7e/68 all replay or reconstruct; server confirms with 7c
   and starts the world). The real client's post-spawn frames embed values computed
   by the WASM from shield state (trust score, HUD readings, environment). Those are
   the `checksumRef`/`b2`/`h/p/q/r`/e2-digest unknowns from
   capture-2026-12-16.md. Format-plausible garbage fails a server cross-check ⇒
   the server stops simulating the cell ⇒ world stream silence at +2–3s, no 1008.
2. **e5 byte3 ≈ FPS.** Observed values 0x20,0x28,0x29,0x2a,0x5c = 32–92 — the exact
   band of the HUD FPS reading that the engine is wired to read from `#pFps`.
   DONE: `e5Style: "fps"` added (lib/packets.js `plausibleFps()`), config
   switched to it. The old `rtt` style pinned proxied sessions to 0x5c (the
   clamp ceiling) — a near-constant no real client repeats.
3. **d9 is settled** (later captures, already in the bot): it is the multibox tag
   claim — the server answers `46 "Sign in with your account before using
   multibox"` for account-less senders, and plain play/spectate clients never
   send it. Bot default OFF is correct. The capture doc's "kick differential is
   d9 + pre-auth mouse" hypothesis is superseded by the value-verdict reading.
4. **The mouse stream:** the real play client sends 0x10 from +3ms at ~25Hz
   pre-auth (capture doc). Our single pre-auth frame + synthetic wander may or may
   not matter — the 12-23 controlled experiments showed a moving bot still stalls,
   so mouse cadence is NOT the (only) kill condition. Deprioritize.
5. **Userscript captures on camlan:** verify the nested-realm hooks still see
   anything — with `Se`'s own-property forwarding, prototype send-sniffs are blind
   by design on this build. If the relay has gone quiet since Dec 20, this is why.

## Next steps (ranked)
1. **Get `fonts/0463881d.ttf` + `fonts/8JJz0Dr2.ttf` from a real browser** (only
   blocker for full engine comprehension). Upload alongside the other files.
2. With font2: map `Se`/qe/`crypto.*` calls in the glue → identify the send-path
   imports in the WASM import table → extract the e2/7d/7e/d9/e5 builders.
3. Optional: run the WASM offline (wasmtime/wasmer) with stubbed imports and feed it
   the captured 7A challenges to diff against our crypto.js implementation.
4. Bot-side quick wins while waiting: live-varying e5 FPS byte; keep everything else.

## Reproducing the analysis
```
node scripts/deob/blob-toolkit.js      # extract at[]/Ue/t/alphabets, validates vs runtime logs
node scripts/deob/blob-transform.js    # decode at[]/ut()/Ie()/VM strings -> blob.decoded.js
node scripts/deob/fold-strings.js      # main.js RC4 string-array fold (needs decoders.raw.js)
node scripts/deob/wasm-inspect.js      # WASM section/import/export/strings dump
```
The runtime-instrumented runners (`run-blob-stepped*.js`) neutralize the traps and
tag the 15 VMs; they reproduce the domain-lock spin unless `location.href` contains
`https://gota.io/camlan`.
