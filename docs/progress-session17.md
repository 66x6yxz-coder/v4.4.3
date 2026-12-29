# Session 17 — 2026-12-23: the camlan client source, cracked open

Full write-up: `docs/camlan-shield-analysis-2026-12-23.md` (this file is the short log).

## What happened
User uploaded the newest camlan client files (jquery.min.js, main.js, camlan2.txt
HTML, 000db29a). All three code files were fully deobfuscated:

- **jquery.min.js is not jQuery**: 35.6KB jQuery + 140KB VM-protected shield spliced
  mid-file. Decoded statically (base-91 string pool with per-case alphabets,
  sum-dispatch VMs, XOR strings, Me/Knuth-keystream namespace names).
- **main.js** (obfuscator.io RC4): folded 915 string callsites — it is ONLY the
  menu/HUD UI. No WebSocket, no fingerprint, no engine.
- **000db29a**: valid Rust→WASM engine, 58 imports (module `a`), 49 exports,
  base36 + custom ~90-char alphabets in its data section.

## Key findings (details in the analysis doc)
1. Hidden iframe → pristine natives; trust score `fe = B*L(Q)*_*Y*ce()` exposed via
   `window.ixSJE` getter (`fe *= ce()` per read, zeroed by untrusted events).
2. Private API: `crypto.qa1RB` = Worker-shielded fetch, `crypto.JfInE` = invisible
   WebSocket subclass (own-instance props → prototype hooks are blind),
   `crypto.b75iW` = decryptor, `window.bt7LW` = engine-handle setter.
3. Engine boot: two fake `.ttf` files fetched via the shield — #1 decrypted into the
   WASM module, #2 is TEXT used as the body of the glue arrow function
   `(__8omtn4,__u8qahb,__xkhx0c)=>{ … }`. **We don't have these two files**
   (Cloudflare 403s the sandbox: "VPN Detected"). They are the remaining blocker.
4. DOMContentLoaded wiring renames HUD spans (`#pFps span`→`playerFps` …) and wraps
   `getElementById/querySelector(All)` — the engine READS the HUD (ID/FPS/ping/
   cells/score) through instrumented getters.
5. Kill-differential verdict: the stall is a **value** verdict on shield-derived
   fingerprint fields (checksumRef/b2/7e h-p-q-r/e2), not a shape/timing problem.
   e5's varying byte (32–92 observed) is almost certainly the HUD FPS reading.
   Mouse cadence deprioritized (moving-bot experiment already disproved it as the
   sole cause).

## Action items
- [ ] User: pull `https://gota.io/fonts/0463881d.ttf` + `https://gota.io/fonts/8JJz0Dr2.ttf`
      from a real browser (DevTools network tab) and upload — then we finish the
      engine (glue → WASM import map → exact e2/7d/7e/d9/e5 builders).
- [x] Bot: e5 byte3 now a plausible per-session FPS — `e5Style: "fps"` in
      lib/packets.js (plausibleFps: 38-58 / 60-75 / 76-92 weighted), config.json
      switched, log shows the sampled value. crypto selftest still 29/29.
- [ ] Verify the userscript nested-realm hooks still produce captures on the camlan
      build (`Se` bypasses prototype send-sniffs by design).
- [ ] Optional: offline-WASM harness feeding captured 7A challenges to diff the
      engine's 7B/e2 against crypto.js (needs the glue first — blocked on fonts).

Artifacts: `docs/deob/camlan-shield.decoded.js`, `docs/deob/main.readable.js`,
`docs/deob/wasm-000db29a.txt`, `docs/deob/me-strings.json`.
