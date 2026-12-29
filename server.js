#!/usr/bin/env node
'use strict';
/*
 * server.js — the local hub.
 *
 * Listens on 127.0.0.1:5000 (configurable) and speaks two simple protocols
 * with the browser userscript:
 *   WebSocket (ws://127.0.0.1:5000)  — JSON text frames
 *   HTTP      (http://127.0.0.1:5000)— POST /msg (same JSON), GET /status
 * Messages (both transports, identical shape):
 *   {t:'server', url, origin, host}  game server detected by the userscript
 *   {t:'mouse', x, y}                main player mouse (from TX 0x10 hook)
 *   {t:'split'}                      split all bots
 *   {t:'feed', down: true|false}     hold/release feed
 *   {t:'stop'}                       stop all bots
 *   {t:'maxlive', n}                 live-bot target (slider): bots i<n spawn,
 *                                    i>=n despawn back to spectate (joinMode hold)
 *   {t:'spawnall'} / {t:'despawnall'} buttons for the same
 *   {t:'status'}                     request a status push
 *   {t:'tx', op, n, hx}              ONE client TX frame (hex) — first of its
 *                                    opcode per connection; opcode census data
 *   {t:'txcensus', ops, frames}      periodic per-opcode TX counts from the
 *                                    real client (what we must imitate)
 *
 * Commands:
 *   node server.js            run the hub (waits for the userscript).
 *                              Boot order: proxy-account gate → AUTO-WARM of
 *                              every exit in the pool (v4.2.0: fresh exits
 *                              replayed, cookie-less exits NSL-solved first)
 *                              → hub. --no-warm skips the warm step,
 *                              --warm-only warms and exits.
 *   node server.js exits      exit-IP health report (warm/cold/degraded/burned)
 *                              --reset <key|prefix|all>   revive burned exit(s)
 *                              --resolve           re-ask ip-api for real exit IPs
 *   node server.js cookies    cf_clearance jar report (what warm.js captured
 *                              per exit; bots replay it + the warm browser's
 *                              UA on the WS upgrade — the golden-paste Cookie)
 *   node server.js test [...]  1 verbose bot; --url ws://... | --proxy i | --direct
 *                              --replay7e — bot reuses the browser's captured
 *                                  h/p/q/r with its OWN s (kick A/B test)
 *                              --clone — the bot resends the browser's ENTIRE
 *                                  captured 7d (decoded live) + its 7e
 *                                  verbatim, salt re-bound to its own
 *                                  challenge — the decisive fingerprint A/B
 *                                  (best with --tunnel)
 *                              --caps — dump every captured frame + the bot's
 *                                  own 7d plaintext to caps.jsonl (for the
 *                                  agent to reverse h/p/q/r offline)
 *   node server.js demo        full offline demo against tools/fake-server.js
 *   node server.js solve <7a-hex>          print the 7B answer (cross-check!)
 *   node server.js e2 <7a-hex> [camlan|std] print the e2 digest
 *   node server.js selftest    run the crypto selftests
 *   node server.js proxies     print the parsed proxy table (masked)
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const WebSocket = require('ws');

const cryptoLib = require('./lib/crypto');
const { BotManager, parseProxies, loadProxyFile } = require('./lib/manager');
const { ExitRegistry } = require('./lib/exits');
const P = require('./lib/packets');

const ROOT = __dirname;

// ---------------------------------------------------------------- config
function loadConfig(file) {
  const p = file || path.join(ROOT, 'config.json');
  let cfg = {};
  try { cfg = JSON.parse(fs.readFileSync(p, 'utf8')); } catch { /* optional */ }
  return cfg;
}

function mask(s) { return s == null ? '' : `${String(s).slice(0, 2)}***(${String(s).length})`; }

// ---------------------------------------------------------------- hub
// capture-style wall clock on every hub/bot line — the 18:33 play capture
// that decoded the frame order carried [HH:MM:SS.mmm] on every frame; our
// logs now do too, so a live kick can be timed against each handshake step
function tsNow() {
  const d = new Date();
  return `[${d.toTimeString().slice(0, 8)}.${String(d.getMilliseconds()).padStart(3, '0')}]`;
}

function createHub(cfg, opts = {}) {
  const log = (line) => {
    if (opts.quiet !== true) console.log(`${tsNow()} ${line}`);
    opts.onLog && opts.onLog(line);
  };

  // ---- donor library persistence (v4.0.0): join once per machine, EVER ----
  // Machine identities captured from your browser (7A+7d+7e → decoded mx)
  // now survive hub restarts in donors.json. The old flow (hub → join in
  // browser → back to menu → dial) is only needed ONCE per browser/machine;
  // after that the hub boots armed and dials immediately.
  if (!Array.isArray(cfg._browserFPs)) {
    try {
      const saved = JSON.parse(fs.readFileSync(path.join(ROOT, 'donors.json'), 'utf8'));
      if (Array.isArray(saved) && saved.length) {
        cfg._browserFPs = saved.filter((d) => d && d.blob && d.blob.mx);
        cfg._browserLeft = Date.now(); // identity already free — dial immediately
        // v4.0.1 — THE missing wiring (the "it worked before, now not" bug):
        // v4.0.0 loaded donors.json but never set cloneFP, so a plain
        // `node server.js` ran every bot on SYNTHETIC identities — the exact
        // 1008 "Invalid session" sweeps the PoC's `test --clone` had beaten.
        // donors.json existing IS the arm signal now (opt out: --noclone).
        if (cfg._browserFPs.length && cfg.cloneFP !== false) {
          cfg.cloneFP = true;
          const perDonor = cfg.botsPerDonor || 1;
          const cap = cfg._browserFPs.length * perDonor;
          if (cfg.count == null) {
            cfg.count = Math.max(1, cap);
            log(`[hub] clone ARMED from donors.json — farm size defaults to donor capacity: ${cfg._browserFPs.length} donor(s) × ${perDonor} = ${cfg.count} bot(s). Bots beyond that wear SYNTHETIC identities (the server sweeps them with 1008 — the 12:56 run). Scale by harvesting more donors: join once per browser/profile, or tools/warm.js. Override: --count N or the in-game slider.`);
          } else {
            log(`[hub] clone ARMED from donors.json — --count ${cfg.count} pinned; bots beyond donor capacity (${cap}) wear synthetic identities (1008 sweep risk)`);
          }
        }
        log(`[hub] donor library loaded (donors.json): ${cfg._browserFPs.length} machine identity(ies), mx=${cfg._browserFPs.map((d) => d.blob.mx).join(' · ')}${cfg.cloneFP ? ' — bots dial immediately, no browser join needed this run' : ' (--noclone: bots keep synthetic identities this run)'}`);
      }
    } catch { /* no donors.json yet — the first browser join creates it */ }
  }

  const manager = new BotManager(cfg, (m) => log(`[hub] ${m}`));
  manager.on('log', (line) => log(`[bot] ${line}`));

  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && (req.url === '/status' || req.url === '/status/')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(manager.status()));
      return;
    }
    if (req.method === 'POST' && (req.url === '/msg' || req.url === '/')) {
      let body = '';
      req.on('data', (c) => { body += c; if (body.length > 4096) req.destroy(); });
      req.on('end', () => {
        try { handleMsg(JSON.parse(body)); res.writeHead(200); res.end('ok'); }
        catch (e) { res.writeHead(400); res.end(String(e.message || e)); }
      });
      return;
    }
    res.writeHead(404); res.end('not found');
  });

  const wss = new WebSocket.Server({ server });
  const clients = new Set();

  // ---- bot tunnels (transport: "tunnel" — bots dial through the browser) ----
  const tunnels = new Map(); // id -> TunnelSocket
  let scriptSock = null; // latest live userscript ws connection
  let pinnedIgnore = null; // last userscript server-change ignored by the test-mode pin
  // v3.4.6: tunnel messages used to be DROPPED when no userscript page was
  // connected. 2026-12-21 21:02:55 run: the hold gate released exactly as the
  // page switched game servers — tn-open went to the dying page, the next
  // page connected 1.5s later, and the bot waited in CONNECTING forever,
  // silently (zero [B0] logs). Now they queue and flush the moment a page
  // connects; TunnelSocket additionally dies loudly after 12s.
  const tunnelQueue = [];
  const tunnelSend = (obj) => {
    if (scriptSock && scriptSock.readyState === WebSocket.OPEN) {
      try { scriptSock.send(JSON.stringify(obj)); return; } catch { /* fall through to the queue */ }
    }
    if (tunnelQueue.length < 512) tunnelQueue.push(obj);
    if (obj.t === 'tn-open') log(`[tunnel] #${obj.id} tn-open queued — no live userscript page (flushes on the next "userscript connected")`);
  };
  const tunnelHub = {
    registerTunnel: (t) => tunnels.set(t.id, t),
    unregisterTunnel: (id) => tunnels.delete(id),
    tunnelSend,
  };
  manager.tunnelHub = tunnelHub;

  // ---- real-client TX captures (ground truth for bot behavior) ----
  // {t:'tx'} arrives once per NEW opcode (or changed content) per game
  // connection; txcensus carries the per-opcode frame counts. First-seen
  // frames are logged; the latest of each opcode is kept for replay/diff.
  const txSeen = new Map(); // op -> {hex, len, ts, count}
  let lastBrowser7e = null; // the browser's latest 7e string — logs every dice rotation
  let lastBrowser7dJson = null; // the browser's latest decrypted 7d JSON — schema-drift detector (2026-12-22)
  // the browser's own 7A challenge (from userscript 2.9.1+) + what OUR solver
  // would answer — armed by rx7a, consumed by the 7B/e2 self-test in case 'tx'
  let browser7a = null;
  let browser7aHex = null; // raw hex, NOT consumed by the self-test (--clone decrypts the browser 7d with it)
  let browser7dHex = null; // latest browser 7d TX — pairs with the latest 7A (the browser's 7d follows its 7A)
  const opLabel = (op) => `0x${op.toString(16).padStart(2, '0')}(${P.opName(op).replace(/[^a-z0-9-]/gi, '')})`;

  const pushStatus = () => {
    const s = JSON.stringify({ t: 'status', ...manager.status(), clientTx: [...txSeen.entries()].map(([op, v]) => ({ op, len: v.len, count: v.count })) });
    for (const c of clients) { if (c.readyState === WebSocket.OPEN) c.send(s); }
  };
  setInterval(pushStatus, 1000).unref();

  // ---- clone-mode gate: the browser must LEAVE the game before we dial ----
  // Both 2026-12-17 runs (23:22:12 and 23:23:55): the bot dialed ~200ms
  // after "clone armed" while the browser was still PLAYING (its mouse
  // census kept climbing the whole time) — same fingerprint on two live
  // sessions, and the server 1008-kicked the duplicate ~28ms after its 7e.
  // The 0x10 heartbeat (~35-40/s in game, silent at the menu) says when the
  // fingerprint is free again. 4s of silence = left the game (one 0x10
  // frame is ~25-28ms apart; 4s ≈ 140 missed frames — no in-game gap comes
  // close; idle-spectate silence is the one caveat, hence the step-2 wording
  // "back to the menu", not "stand still").
  if (cfg.cloneFP) {
    let browserInGame = Date.now() - (cfg._browserLastMouseTs || 0) < 4000;
    const gateWatcher = setInterval(() => {
      const inGame = Date.now() - (cfg._browserLastMouseTs || 0) < 4000;
      if (inGame === browserInGame) return;
      browserInGame = inGame;
      if (!inGame) {
        if (cfg._browserFP && !cfg._browserLeft) {
          cfg._browserLeft = Date.now(); // opens the manager's dial gate
          log("[hub] your browser LEFT the game → the fingerprint is free — dialing the clone now. Don't rejoin while it runs.");
        }
      } else if (manager.running && manager.bots.some((b) => b.ws || b.state === 'spawned' || b.state === 'observing')) {
        log('[hub] ℹ your browser is back IN the game — fine (the bot derives its dice from its own challenge, like a second tab), but if this run still gets a 1008, leave via the MENU button (ESC only pauses — it does NOT close the socket) and retest with the browser out');
      }
    }, 500);
    gateWatcher.unref();
  }

  let graceTimer = null;
  const armGrace = () => {
    if (opts.testMode) return;
    clearTimeout(graceTimer);
    graceTimer = setTimeout(() => {
      if (clients.size === 0 && manager.running) {
        log('[hub] userscript gone >15s — stopping bots');
        manager.stopBots();
      }
    }, 15000);
  };

  function handleMsg(msg) {
    if (!msg || typeof msg.t !== 'string') return;
    switch (msg.t) {
      case 'server': {
        // the real browser's identity rides along — bots reuse it for their
        // WS upgrade headers so the farm looks like the machine it runs on
        if (msg.ua) { cfg.clientUa = String(msg.ua); manager.clientUa = cfg.clientUa; }
        if (msg.lang) cfg.clientLang = String(msg.lang);
        // TEST MODE PINS THE TARGET (v3.4.2): while you sit in the hub/menu the
        // userscript alternates between your last two game servers every few
        // seconds — 2026-12-21 22:12: each "change" destroyed + redialed the
        // test bot, killing two LIVE 4.5s sessions (world + leaderboard
        // streaming) that had NOT been kicked. First target wins in test.
        if (opts.testMode && manager.gameUrl) {
          if (pinnedIgnore !== msg.url) {
            pinnedIgnore = msg.url;
            log(`[hub] test mode: target pinned to ${manager.gameUrl} — ignoring userscript change to ${msg.url} (the pin protects the test)`);
          }
          break;
        }
        const r = manager.setServer(msg.url, msg.origin, msg.host);
        log(`[hub] game server: ${r.url} (profile=${r.profile}${cfg.clientUa ? `, clientUa=${cfg.clientUa.slice(0, 40)}…` : ''})`);
        break;
      }
      case 'mouse': {
        // the browser's game heartbeat: 0x10 flows ~35-40/s while it is IN
        // the game and stops dead at the menu — the clone gate keys off this
        // (cfg._browserLastMouseTs, hub watcher below)
        cfg._browserLastMouseTs = Date.now();
        manager.setMouse(msg.x | 0, msg.y | 0);
        break;
      }
      case 'split': manager.splitAll(); break;
      case 'feed': manager.feed(!!msg.down); break;
      case 'stop': manager.stopBots(); break;
      case 'maxlive': {
        const v = manager.setMaxLive(msg.n | 0);
        log(`[hub] live-bots slider → ${v}`);
        break;
      }
      case 'spawnall': log(`[hub] spawn all → ${manager.spawnAll()}`); break;
      case 'despawnall': log(`[hub] despawn all → ${manager.despawnAll()}`); break;
      case 'status': pushStatus(); break;
      case 'tx': {
        const op = msg.op | 0;
        const hx = typeof msg.hx === 'string' ? msg.hx.toLowerCase().replace(/[^0-9a-f]/g, '') : '';
        if (hx && hx.length % 2 === 0) {
          // ★ live crypto self-test: when the browser answers its captured 7A,
          // compare its actual 7B/e2 bytes with OUR solver's — instantly tells
          // us if the current server build changed its version-proof.
          if (browser7a && (op === 0x7b || op === 0xe2)) {
            try {
              if (op === 0x7b) {
                if (hx === browser7a.want7b) log('[hub] ✅ live self-test: browser 7B frame == our solve7B (bit-exact for this server build)');
                else log(`[hub] ⚠ live self-test: browser 7B ${hx.slice(0, 44)}… != our ${browser7a.want7b.slice(0, 44)}… — SERVER BUILD CHANGED, paste this line to the agent`);
              } else {
                const digestAscii = Buffer.from(hx.slice(6, 70), 'hex').toString('latin1'); // e2 01 00 <32 ascii> 00
                if (digestAscii === browser7a.wantE2) log('[hub] ✅ live self-test: browser e2 == our e2Digest (version-proof CURRENT for this server build)');
                else log(`[hub] ⚠ live self-test: browser e2 "${digestAscii}" != our "${browser7a.wantE2}" — SERVER BUILD CHANGED, paste this line to the agent: 7A=${browser7aHex || '?'} e2=${digestAscii}`);
                browser7a = null; // 7B + e2 both compared — challenge consumed
              }
            } catch (e) { log(`[hub] self-test error: ${e.message}`); }
          }
          const prev = txSeen.get(op);
          // latest browser 7d TX (kept for --clone: pairs with the latest rx7a)
          if (op === 0x7d) browser7dHex = hx;
          // ★ browser 7e captured: (a) marks the browser's login COMPLETE — the
          // tunnel dial-gate opens here; (b) --replay7e arms its real h/p/q/r
          // (with our own s); (c) --clone arms the IDENTITY DONOR: decrypt its
          // 7d with its own 7A, self-check s — the bot then keeps the machine
          // fields and derives its session dice from ITS OWN 7A (the dice are
          // SERVER-ISSUED inside each challenge — session-6 crack; the
          // browser's belong to the browser's challenge, never replayable)
          if (op === 0x7e) {
            try {
              const s7e = Buffer.from(hx, 'hex').slice(2).toString('latin1');
              const g = (k) => (new RegExp(`\\|${k}:([0-9A-Za-z]+)`).exec(s7e) || [])[1] || null;
              const f = { h: g('h'), p: g('p'), q: g('q'), r: g('r'), s: g('s') };
              cfg._browserAuthed = Date.now(); // the browser finished its own login
              // session-dice rotation made visible: each join gets a fresh
              // 7A, so the challenge dice (and h/p/q/r) differ on EVERY join.
              // Log each new set so a stale-capture confusion can never recur.
              if (s7e !== lastBrowser7e) {
                lastBrowser7e = s7e;
                log(`[hub] browser 7e (this join): h:${f.h} p:${f.p} q:${f.q} r:${f.r} s:${f.s} — dice rotate per join (each 7A issues fresh ones; the bot derives its own from its OWN challenge, never these)`);
              }
              if (cfg.replay7e && f.h && f.p && f.q && f.r && (!cfg._browser7eFields || cfg._browser7eFields.h !== f.h)) {
                cfg._browser7eFields = f;
                log(`[hub] replay armed — browser 7e captured: h:${f.h} p:${f.p} q:${f.q} r:${f.r} (⚠ these dice were issued to the BROWSER's challenge — replaying them on another connection is expected to eat the 1008)`);
              }
              // ---- donor library (v3.3.6) ----
              // Decode EVERY browser identity that presents itself (cloneFP or not):
              // each DIFFERENT browser/profile/machine that joins through this hub
              // becomes a donor the clone bots can borrow. Same machine -> same mx
              // -> deduped. cfg._browserFPs is the library; bot.js spreads bots
              // across it round-robin (botsPerDonor tabs per machine max).
              if (f.h && f.s && browser7aHex && browser7dHex) {
                try {
                  const blob = JSON.parse(cryptoLib.decrypt7d(Buffer.from(browser7dHex, 'hex').slice(3), Buffer.from(browser7aHex, 'hex')));
                  if (!blob.mx) throw new Error('decoded 7d has no mx');
                  if (cryptoLib.base36Encode(cryptoLib.fnv1a32(blob.mx)) !== f.s) throw new Error(`decode self-check failed (7e s=${f.s} != fnv1a(mx) of the decoded blob)`);
                  if (!Array.isArray(cfg._browserFPs)) cfg._browserFPs = [];
                  if (!cfg._browserFPs.some((d) => d.blob.mx === blob.mx)) {
                    if (cfg._browserFPs.length >= 8) cfg._browserFPs.shift(); // keep the 8 freshest
                    cfg._browserFPs.push({ blob, sevenE: s7e, at: Date.now() });
                    log(`[hub] donor library: captured machine identity mx=${blob.mx} (${cfg._browserFPs.length} donor(s)${cfg.cloneFP ? '' : ' — arming clone NOW'})`);
                    // v4.0.0: persist — the next hub start boots armed
                    try { fs.writeFileSync(path.join(ROOT, 'donors.json'), JSON.stringify(cfg._browserFPs, null, 2)); } catch { /* read-only fs: in-memory only */ }
                    if (cfg.saveCaps) { try { fs.appendFileSync(cfg.saveCaps, JSON.stringify({ t: 'browser7d', sevenE: s7e, json: JSON.stringify(blob) }) + '\n'); } catch { /* ignore */ } }
                    // v4.0.2: the 13:24 run — server started while the user was
                    // still in spectate, browser joined 300ms AFTER the 9 bots
                    // dialed. v4.0.1 only armed cloneFP from donors.json at
                    // STARTUP, so a mid-run capture left it disarmed and every
                    // bot handshook a SYNTHETIC mx (the 1008 sweeps on B8/B4).
                    // Arm HERE, and recycle the synthetic sockets cleanly.
                    if (cfg.cloneFP !== true) {
                      cfg.cloneFP = true;
                      log('[hub] clone ARMED mid-run (this browser join) — bots answering their NEXT challenge wear this machine identity');
                    }
                    try { manager.onDonorArmed(); } catch (e) { log(`[hub] onDonorArmed errored: ${e.message}`); }
                  }
                  if (cfg.cloneFP) cfg._browserFP = cfg._browserFPs[cfg._browserFPs.length - 1];
                  // (browser7d cap save moved inside the new-donor branch)
                  // live challenge-dice self-test: the browser's own 7e must
                  // reproduce byte-exact from its own 7A (session-6 crack).
                  // If this ever fails, the server build changed the game.
                  try {
                    const f7a = Buffer.from(browser7aHex, 'hex');
                    const p7 = cryptoLib.parse7A(f7a);
                    const bt = cryptoLib.base36Encode(cryptoLib.solve7B(f7a).answerInt >>> 0);
                    const sBr = cryptoLib.base36Encode(cryptoLib.fnv1a32(blob.mx));
                    const diceOk = cryptoLib.base36Encode(cryptoLib.fnv1a32(`v5|t${bt}|f0|s${sBr}`)) === f.h
                      && cryptoLib.base36Encode(cryptoLib.fnv1a32(`p|${bt}|${(p7.roomPad ^ p7.nonce) >>> 0}`)) === f.p
                      && cryptoLib.base36Encode(cryptoLib.fnv1a32(`q|${bt}|${(p7.t0 ^ p7.t1) >>> 0}`)) === f.q
                      && cryptoLib.base36Encode(cryptoLib.fnv1a32(`r|${bt}|${(p7.randmagic ^ p7.t3) >>> 0}`)) === f.r
                      && cryptoLib.base36Encode(p7.t4 & 0xff) === blob.checksumRef;
                    log(diceOk
                      ? '[hub] ✅ live self-test: the browser\'s 7e reproduces byte-exact from its own 7A (t=answerInt, pRaw=roomPad^nonce, qRaw=t0^t1, rRaw=randmagic^t3, B=t4, cr=b36(t4&0xff)) — the challenge-dice crack is current for this server build'
                      : '[hub] ⚠ live self-test FAILED: the challenge-dice derivation did NOT reproduce the browser\'s 7e — the server build changed something. Dice will not validate; do not waste dials.');
                  } catch (e2) { log(`[hub] ⚠ live self-test errored: ${e2.message}`); }
                  // ---- live 7d SCHEMA self-test (added 2026-12-22) ----
                  // The 7d is the ONLY handshake frame no self-test ever covered.
                  // Dec-17 caps: browser payload 557-558B vs our builder 556B
                  // (identical schema). Dec-22 live: browser sends 567B payload
                  // while our builder sends ~550B — a ~17B structural gap that
                  // appeared after a client update. This test makes the drift
                  // visible in the log on every browser join: dumps the
                  // decrypted browser blob + diffs field sets against OUR
                  // builder. Missing fields here = the 7d is stale = the 1008
                  // "Invalid session" suspect #1.
                  try {
                    const bjson = JSON.stringify(blob);
                    if (bjson !== lastBrowser7dJson) {
                      lastBrowser7dJson = bjson;
                      log(`[hub] ◀ browser 7d decrypted (${bjson.length}B payload, this build — paste to the agent): ${bjson}`);
                      const fpLib = require('./lib/fp');
                      const f7A = Buffer.from(browser7aHex, 'hex');
                      const ours = JSON.parse(fpLib.buildSessionFingerprint(fpLib.getOrCreateIdentity(0, cfg), f7A, { profile: 'camlan' }).json);
                      const flatten = (o, p = '') => Object.entries(o).flatMap(([k, v]) =>
                        (v && typeof v === 'object' && !Array.isArray(v)) ? flatten(v, `${p}${k}.`) : [[`${p}${k}`, v]]);
                      const B = new Map(flatten(blob));
                      const O = new Map(flatten(ours));
                      const missing = [...B.keys()].filter((k) => !O.has(k));
                      const extra = [...O.keys()].filter((k) => !B.has(k));
                      const rows = [];
                      let delta = 0;
                      for (const k of [...B.keys()]) {
                        if (!O.has(k)) continue;
                        const bl = JSON.stringify(B.get(k)).length;
                        const ol = JSON.stringify(O.get(k)).length;
                        if (bl !== ol) rows.push(`      ${k}: browser ${bl}B vs ours ${ol}B (${bl - ol >= 0 ? '+' : ''}${bl - ol})`);
                        delta += bl - ol;
                      }
                      log(`[hub] 7d schema self-test: browser payload ${bjson.length}B vs our builder ${JSON.stringify(ours).length}B (Δ ${bjson.length - JSON.stringify(ours).length}B)`);
                      if (!missing.length && !extra.length) {
                        log('[hub] ✅ live self-test: browser 7d field set == our builder field set (schema current; remaining Δ is value-length variance only)');
                      } else {
                        for (const k of missing) log(`[hub] ⚠ 7d SCHEMA DRIFT — field the browser sends and WE DON'T: ${k} = ${JSON.stringify(B.get(k))} — our 7d is stale, this is a prime 1008 suspect`);
                        for (const k of extra) log(`[hub] ℹ 7d: we send a field the browser doesn't: ${k} = ${JSON.stringify(O.get(k))}`);
                      }
                      if (rows.length) log(`[hub] 7d per-field byte deltas (value length, different machines are fine — watch only for pattern breaks):\n${rows.join('\n')}`);
                    }
                  } catch (e3) { log(`[hub] ⚠ live 7d schema self-test errored: ${e3.message}`); }
                  log(`[hub] clone armed — browser IDENTITY captured + decoded (mx=${blob.mx}, donors=${(cfg._browserFPs || []).length}). Bots reuse ONLY the machine fields and derive their session dice from their OWN 7A — tabs of real machines, cryptographically legitimate.`);
                } catch (e) {
                  if (cfg.cloneFP) log(`[hub] clone arm FAILED: ${e.message} — join the game once more so a fresh 7A+7d+7e set is captured`);
                }
              }
            } catch { /* ignore */ }
          }
          if (cfg.saveCaps) {
            try { fs.appendFileSync(cfg.saveCaps, `${JSON.stringify({ t: 'tx', op, n: msg.n | 0, hx })}\n`); } catch { /* ignore */ }
          }
          if (!prev || prev.hex !== hx) {
            txSeen.set(op, { hex: hx, len: msg.n | 0 || hx.length / 2, ts: Date.now(), count: prev ? prev.count + 1 : 1 });
            if (!prev) {
              log(`[hub] client TX ${opLabel(op)} ${hx.length / 2}B captured — ${hx.slice(0, 96)}${hx.length > 96 ? '…' : ''}`);
            }
          } else if (prev) { prev.ts = Date.now(); prev.count++; }
        }
        break;
      }
      case 'rx7a': {
        // ★ the browser's own 7A challenge, captured live from whatever server
        // the user joined (userscript 2.9.1+). Arms the self-test: when the
        // browser's 7B/e2 census frames arrive (case 'tx'), they are compared
        // with our solver's output for THIS challenge.
        try {
          const f = Buffer.from(String(msg.hx || '').replace(/[^0-9a-f]/gi, ''), 'hex');
          if (f.length > 8 && f[0] === 0x7a) {
            if (cfg.saveCaps) { try { fs.appendFileSync(cfg.saveCaps, `${JSON.stringify({ t: 'rx7a', hx: f.toString('hex') })}\n`); } catch { /* ignore */ } }
            const prof = manager.profile || 'camlan';
            browser7aHex = f.toString('hex'); // keep the raw challenge — --clone decrypts the browser 7d with it
            browser7dHex = null; // new browser session: its 7d (which follows) must pair with THIS 7A
            browser7a = {
              want7b: cryptoLib.build7BFrame(f).toString('hex'),
              wantE2: cryptoLib.e2Digest(f, prof, cfg.stdKeys),
            };
            log(`[hub] ◀ browser 7A challenge captured (${f.length}B, profile=${prof})${msg.replay ? ` — RETRO-ARM (cached, captured ~${msg.age}s ago by userscript 2.9.3; leave to menu → play to arm a FRESH one)` : ' — live crypto self-test armed; watch for the ✅/⚠ lines when your client answers'}`);
          }
        } catch (e) { log(`[hub] rx7a error: ${e.message}`); }
        break;
      }
      case 'txcensus': {
        const ops = msg.ops || {};
        const parts = Object.keys(ops)
          .map((k) => ({ op: parseInt(k, 10), n: ops[k] }))
          .sort((a, b) => b.n - a.n)
          .slice(0, 10)
          .map((e) => `${P.opName(e.op)}×${e.n}`);
        if (parts.length) log(`[hub] client TX census (${msg.frames | 0} frames): ${parts.join('  ')}`);
        break;
      }
      // ---- bot tunnel relay (userscript → hub) ----
      case 'tn-opened': {
        const t = tunnels.get(msg.id);
        if (!t) break;
        if (msg.ok) { t._onOpened(); log(`[tunnel] #${msg.id} open via browser (${t.url})`); }
        else { log(`[tunnel] #${msg.id} open FAILED in browser: ${msg.err || 'unknown'}`); t._onClosed(0, 'tunnel-open-failed'); }
        break;
      }
      case 'tn-rx': {
        const t = tunnels.get(msg.id);
        const hx = typeof msg.hx === 'string' ? msg.hx.toLowerCase().replace(/[^0-9a-f]/g, '') : '';
        if (t && hx && hx.length % 2 === 0) t._onMessage(hx);
        break;
      }
      case 'tn-closed': {
        const t = tunnels.get(msg.id);
        if (t) { log(`[tunnel] #${msg.id} closed (${msg.code}${msg.reason ? ` ${msg.reason}` : ''})`); t._onClosed(msg.code | 0, msg.reason || ''); }
        break;
      }
      default: break;
    }
  }

  wss.on('connection', (ws) => {
    clients.add(ws);
    scriptSock = ws; // latest connection drives bot tunnels
    log('[hub] userscript connected');
    // v3.4.6: flush tunnel messages queued while no page was connected
    {
      let flushed = 0;
      while (tunnelQueue.length && scriptSock.readyState === WebSocket.OPEN) {
        const obj = tunnelQueue.shift();
        try { scriptSock.send(JSON.stringify(obj)); flushed++; } catch { break; }
      }
      if (flushed) log(`[tunnel] flushed ${flushed} queued message(s) to the fresh page`);
    }
    clearTimeout(graceTimer);
    ws.on('message', (m) => {
      try { handleMsg(JSON.parse(m.toString())); } catch (e) { log(`[hub] bad message: ${e.message}`); }
    });
    ws.on('close', () => {
      clients.delete(ws);
      if (scriptSock === ws) {
        scriptSock = null;
        // tunnels died with the page — tell the bots so they respawn cleanly
        if (tunnels.size) log(`[tunnel] userscript page disconnected — closing ${tunnels.size} tunnel socket(s) (bots respawn; their tn-opens re-queue)`);
        for (const t of tunnels.values()) t._onClosed(1006, 'userscript-disconnected');
        tunnels.clear();
      }
      armGrace();
    });
    ws.on('error', () => { try { ws.terminate(); } catch { /* ignore */ } clients.delete(ws); if (scriptSock === ws) scriptSock = null; armGrace(); });
    ws.send(JSON.stringify({ t: 'status', ...manager.status() }));
  });

  // v3.4.8: EADDRINUSE used to be an unhandled 'error' on the WebSocketServer
  // → raw stack trace (2026-12-24 user log: three crashes in a row because an
  // older hub process still held :5000). Now: explain it, then walk up ports
  // 5000→5009 so a second instance still runs. NOTE the userscript defaults
  // to :5000 — on a bumped port set localStorage.gotaBotsHub accordingly
  // (or just kill the old process: netstat -ano | findstr :5000 → taskkill /PID <pid> /F).
  const basePort = cfg.hubPort || 5000;
  const hubLog = (p) => log(`[hub] listening on ws://127.0.0.1:${p} (+ http://127.0.0.1:${p})`);
  (function tryListen(port, left) {
    const onError = (err) => {
      if (err.code !== 'EADDRINUSE') { console.error(`[hub] listen error: ${err.message}`); process.exit(1); }
      if (left > 0) {
        if (port === basePort) {
          log(`[hub] ⚠ port ${port} is busy — another hub is still running (old terminal window? zombie node?). Kill it: netstat -ano | findstr :${port} → taskkill /PID <pid> /F`);
        }
        log(`[hub] falling back to port ${port + 1}${port + 1 !== basePort + 9 ? '' : ' (last try)'} — userscript: localStorage.gotaBotsHub = 'ws://127.0.0.1:${port + 1}'`);
        tryListen(port + 1, left - 1);
      } else {
        log(`[hub] ✗ ports ${basePort}..${port} all busy — free one (taskkill) or set "hubPort" in config.json`);
        process.exit(1);
      }
    };
    // NOTE the handler goes on wss, NOT server: ws's WebSocketServer re-emits
    // the http server's 'error' on itself (websocket-server.js:132) and its
    // own listener runs first — a handler on `server` never gets reached.
    wss.once('error', onError);
    server.listen(port, '127.0.0.1', () => {
      // guard: on a failed listen Node may still run this callback — only log
      // if we actually hold THIS port
      if (!server.address() || server.address().port !== port) return;
      wss.removeListener('error', onError); hubLog(port);
    });
  })(basePort, 9);

  return { server, wss, manager, log, handleMsg, pushStatus };
}

// ---------------------------------------------------------------- CLI
async function main() {
  const argv = process.argv.slice(2);
  const cmd = (argv.find((a) => !a.startsWith('--')) || 'run');
  const flags = new Set(argv.filter((a) => a.startsWith('--')).map((a) => a.slice(2).split('=')[0]));
  const flagVal = (name) => {
    const a = argv.find((x) => x.startsWith(`--${name}`));
    if (!a) return null;
    const eq = a.indexOf('=');
    if (eq > 0) return a.slice(eq + 1);
    return argv[argv.indexOf(a) + 1] && !argv[argv.indexOf(a) + 1].startsWith('--') ? argv[argv.indexOf(a) + 1] : null;
  };
  // v3.4.5: a typo'd flag used to run SILENTLY ignored — `node server.js
  // --proxy0` (missing space) started the whole farm instead of one pinned
  // proxy test (2026-12-21 20:43 run). Say it loudly instead.
  const KNOWN_FLAGS = new Set(['hold', 'tunnel', 'direct', 'proxy', 'target', 'url', 'profile', 'replay7e', 'clone', 'caps', 'config', 'verbose', 'no7c', 'count', 'nosynth', 'reset', 'resolve', 'noclone', 'no-warm', 'warm-only', 'only', 'at-once', 'force', 'solve-off', 'skip-proxy-check', 'class-off', 'lean', 'no-lean', 'solve-concurrency', 'dial-any']);
  for (const f of flags) {
    if (!KNOWN_FLAGS.has(f)) {
      console.log(`[hub] ⚠ unknown flag --${f} IGNORED (known: ${[...KNOWN_FLAGS].map((k) => `--${k}`).join(' ')}) — did you mean --proxy ${f.replace(/^proxy/, '') || '?'} (needs the SPACE)?`);
    }
  }
  const cfgFile = flagVal('config');
  const cfg = loadConfig(cfgFile);

  if (cmd === 'selftest' || cmd === 'solve' || cmd === 'e2') {
    process.exit(cryptoLib.cli([cmd, ...argv.slice(argv.indexOf(cmd) + 1).filter((a) => !a.startsWith('--'))]) ? 0 : 1);
  }

  if (cmd === 'proxies') {
    const list = parseProxies(cfg.proxies);
    const file = cfg.proxiesFile != null ? String(cfg.proxiesFile) : 'proxies.txt';
    const fs2 = require('fs');
    const path2 = require('path');
    const abs = path2.isAbsolute(file) ? file : path2.join(process.cwd(), file);
    const loaded = loadProxyFile(abs);
    let extra = [];
    if (loaded) {
      const seen = new Set(list.map((p) => `${p.host}:${p.port}`));
      extra = loaded.proxies.filter((p) => !seen.has(`${p.host}:${p.port}`));
    }
    if (!list.length && !extra.length) { console.log('no proxies configured (fill config.json -> proxies and/or proxies.txt)'); return; }
    console.log(`${list.length} main (config.json) + ${extra.length} extra (${loaded ? 'proxies.txt' : 'no proxies.txt found'}) = ${list.length + extra.length} IPs → ${Math.round(list.length + extra.length) * (cfg.botsPerProxy || 1)} slots at ${cfg.botsPerProxy || 1}/IP`);
    list.forEach((p, i) => console.log(`  [${i}] ${p.host}:${p.port}  user=${mask(p.username)} pass=${mask(p.password)} proto=${p.protocol} (main)`));
    extra.forEach((p, i) => console.log(`  [${list.length + i}] ${p.host}:${p.port}  user=${mask(p.username)} pass=${mask(p.password)} proto=${p.protocol} (proxies.txt)`));
    return;
  }

  if (cmd === 'exits') {
    // exit-IP health report / reset — works OFFLINE from the persisted
    // exits.json (no hub needed). The registry keys are proxy SESSIONS
    // (host:port[@user]); where curl + ip-api answered, the real exit IP is
    // shown too (gateway providers: one host, one port per sticky exit).
    const reg = new ExitRegistry(cfg, (m) => console.log(m));
    const seen = new Set(parseProxies(cfg.proxies).map((p) => `${p.host}:${p.port}`));
    const file = cfg.proxiesFile === '' ? '' : (cfg.proxiesFile != null ? String(cfg.proxiesFile) : 'proxies.txt');
    let pooled = parseProxies(cfg.proxies);
    if (file) {
      const abs = path.isAbsolute(file) ? file : path.join(process.cwd(), file);
      const loaded = loadProxyFile(abs);
      if (loaded) pooled = [...pooled, ...loaded.proxies.filter((p) => !seen.has(`${p.host}:${p.port}`))];
    }
    reg.ensure(pooled);
    const resetArg = flagVal('reset');
    if (flags.has('reset')) {
      const n = reg.reset(resetArg || 'all');
      console.log(`reset ${n} exit(s)${resetArg ? ` matching '${resetArg}'` : ' (all)'} → cold (they rejoin the dial queue)`);
    }
    if (flags.has('resolve')) {
      console.log('resolving real exit IPs through each entry (ip-api, ~1.6s apart) …');
      reg.resolve(pooled).then(() => { reg.flush(); reg.printTable(); });
    } else {
      reg.flush();
      reg.printTable();
    }
    return;
  }

  if (cmd === 'cookies') {
    // v4.0.2: cf_clearance jar report — what tools/warm.js captured per exit,
    // what bots replay on the WS upgrade, and what has gone stale. The jar
    // lives in cookies.json next to exits.json/donors.json.
    const jar = require('./lib/cookies');
    const rows = jar.view();
    if (!rows.length) {
      console.log('cookie jar is EMPTY — no exit has been browser-warmed yet.');
      console.log('  harvest one:  node tools/warm.js --proxy 0     (real Chrome joins through the exit;');
      console.log('                 its cf_clearance + UA are stored and replayed by the next bot dial)');
      return;
    }
    console.log(`${rows.length} exit(s) with a cf_clearance record:`);
    for (const r of rows) {
      const names = r.cookie.split(';').map((s) => s.trim().split('=')[0]).filter(Boolean).join(', ');
      console.log(`  ${require('./lib/exits').shortKey(r.key)}`);
      console.log(`    exit ${r.exitIp} · cookie: ${names} · captured ${r.ageMin} min ago · ${r.fresh ? `fresh ${r.minutesLeft} min left` : 'STALE (pruned on read — bots dial without it)'}`);
      console.log(`    UA  ${r.ua}`);
    }
    return;
  }

  if (cmd === 'test') {
    const testCfg = { ...cfg, testMode: true, verbose: true, count: 1, syntheticInput: !flags.has('nosynth') };
    // a test bot must SPAWN to exercise the kick path — connect-only hold is
    // the farm default now, so override it unless --hold is explicit
    if (flags.has('hold')) {
      testCfg.joinMode = 'hold';
      console.log('[test] joinMode=hold — connect-only (spectate); the SPAWN button/slider joins it later');
    } else if (testCfg.joinMode === 'hold') {
      testCfg.joinMode = 'instant';
      console.log('[test] joinMode forced to instant (a single test bot must spawn to test the kick path — use --hold to test connect-only)');
    }
    if (flags.has('tunnel')) {
      // THE decisive experiment: the bot's socket is opened by the browser
      // itself (perfect TLS/headers/cookies). If it survives where the Node
      // socket didn't, the flag is transport-level, not content-level.
      testCfg.transport = 'tunnel';
      console.log('[test] transport=tunnel — the bot will dial THROUGH your browser (needs the userscript page open)');
    }
    if (flags.has('direct')) {
      testCfg.proxies = [];
      // v3.4.2: '' is the ONLY way to stop the pool from re-loading
      // proxies.txt — v3.4.1's --direct cleared cfg.proxies but the txt
      // loader refilled the pool, so the "your real IP!" run actually
      // dialed through proxy [0] (2026-12-21 22:12 logs). Now it's real.
      testCfg.proxiesFile = '';
    }
    else if (flagVal('proxy') != null) {
      // index into the FULL pool (config.json mains first, then proxies.txt)
      const seen = new Set(parseProxies(cfg.proxies).map((p) => `${p.host}:${p.port}`));
      const file = cfg.proxiesFile != null ? String(cfg.proxiesFile) : 'proxies.txt';
      const abs = path.isAbsolute(file) ? file : path.join(process.cwd(), file);
      const loaded = loadProxyFile(abs);
      const pooled = [...parseProxies(cfg.proxies), ...((loaded && loaded.proxies) || []).filter((p) => !seen.has(`${p.host}:${p.port}`))];
      const idx = parseInt(flagVal('proxy'), 10);
      const chosen = pooled[idx];
      if (!chosen) {
        console.log(`[test] --proxy ${idx}: no such entry (pool has ${pooled.length} proxies: indexes 0..${pooled.length - 1})`);
        return;
      }
      testCfg.proxies = [chosen];
      // v3.4.2: a --proxy N test is now REALLY just that proxy. v3.4.1 kept
      // the other 10 txt proxies in the pool, so after B0 died the "proxy 0"
      // test silently rotated through 45.38.107.97 → 198.23.243.226 → …
      // (2026-12-21 22:12 logs) — mixed-IP verdicts, useless experiment.
      testCfg.proxiesFile = '';
      console.log(`[test] proxy [${idx}] = ${chosen.host}:${chosen.port} (proto=${chosen.protocol}) — pool pinned to this one proxy`);
    }
    const tlsTarget = flagVal('target');
    if (tlsTarget) {
      testCfg._tlsTargetOverride = tlsTarget;
      console.log(`[test] TLS target pinned: ${tlsTarget} (impersonated ClientHello + the matching UA on the WS upgrade)`);
    }
    if (flags.has('replay7e')) {
      testCfg.replay7e = true;
      console.log('[test] replay7e — join the game once in your browser (logged out); once the hub says "replay armed" the bot\'s next attempt reuses your browser\'s h/p/q/r with its own s');
    }
    if (flags.has('clone')) {
      testCfg.cloneFP = true;
      console.log('[test] clone — steps: (1) join a gota.io game in your browser (each DIFFERENT browser/profile you use adds one machine identity to the donor library); (2) when the hub prints "clone armed", the bots reuse the captured machine identities and derive their session dice from their OWN 7A challenges — tabs of real machines. cloneHoldWhileBrowserInGame:false (default) lets the clone respawn while you keep playing.');
    }
    if (flags.has('caps')) {
      testCfg.saveCaps = path.join(ROOT, 'caps.jsonl');
      console.log(`[test] saving full captured frames (browser TX + browser 7A + bot 7d plaintext) to ${testCfg.saveCaps}`);
    }
    const url = flagVal('url') || cfg.testUrl;
    const profile = flagVal('profile');
    if (profile) testCfg.profile = profile;
    if (testCfg.transport !== 'tunnel' && (!testCfg.proxies || !testCfg.proxies.length)) {
      console.log(`[test] no proxy selected — connecting directly (your real IP!)${testCfg.transport === 'utls' ? ' with an impersonated ClientHello' : ''}`);
    }
    const hub = createHub(testCfg, { testMode: true });
    if (url) {
      console.log(`[test] target: ${url}${profile ? ` (profile ${profile})` : ''}`);
      hub.handleMsg({ t: 'server', url });
    } else {
      console.log('[test] no --url and no testUrl in config.json — waiting for the userscript to report the game server');
    }
    return;
  }

  if (cmd === 'demo') {
    const port = 9100;
    console.log('[demo] starting mock game server on ws://127.0.0.1:9100 …');
    const fake = spawn(process.execPath, [path.join(ROOT, 'tools', 'fake-server.js'), '--port', String(port)], { stdio: 'inherit' });
    // hold mode: bots connect as SPECTATORS first, then spawn on command —
    // this rehearses the full 2026-12-16 handshake (7B+e2 burst, 7d salt=t3,
    // e5 after ack, 7e with s=fnv(mx), 68 after 7c) in BOTH modes
    // proxiesFile:'' — the demo is an OFFLINE rehearsal; without this the txt
    // pool loader refilled the 11 proxies and the bots tried to reach the
    // LOCAL fake server through real proxies (socks "NotAllowed" for
    // 127.0.0.1, then http 451/403). v3.4.2.
    const demoCfg = { ...cfg, testMode: true, verbose: true, count: 2, proxies: [], proxiesFile: '', mouseHz: 10, joinMode: 'hold', connectStaggerMs: [200, 600], transport: 'direct' }; // v3.4.4: plain ws:// to the local mock — utls curl tried TLS on a plaintext port (curl:35)
    const hub = createHub(demoCfg, { testMode: true });
    const { manager } = hub;
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    (async () => {
      await wait(500);
      hub.handleMsg({ t: 'server', url: `ws://127.0.0.1:${port}`, origin: 'https://gota.io', host: 'gota.io' });
      console.log('\n[demo] bots are connecting as SPECTATORS (01 join) — watch the 7A→7B/e2/7d burst, e5, 7e, 68 flow\n');
      await wait(4000);
      console.log('[demo] spawning both spectators (the SPAWN button / slider) …');
      manager.spawnAll();
      await wait(3000);
      console.log('[demo] simulating the main player mouse for 5s …');
      for (let i = 0; i < 50; i++) { manager.setMouse(600 + i * 8, 400 + Math.round(Math.sin(i / 5) * 120)); await wait(100); }
      console.log('[demo] split command (E key in the real browser) …');
      manager.splitAll();
      await wait(700);
      console.log('[demo] feed hold (R key) …'); manager.feed(true);
      await wait(1200);
      console.log('[demo] feed release …'); manager.feed(false);
      await wait(1000);
      console.log('[demo] despawning one bot back to spectate (the slider) …');
      manager.setMaxLive(1);
      await wait(2000);
      console.log('[demo] killing both bots via the mock server (0xF0) to test respawn …');
      try { require('http').get(`http://127.0.0.1:${port}/kill`, () => {}); } catch { /* ignore */ }
      await wait(6000);
      console.log('[demo] done. Hub stays up — Ctrl+C to exit. This proved: handshake (both modes), salt=t3, e5/7e/68, spawn/despawn, mouse relay, split, feed, death-detection + respawn.');
    })();
    const bye = () => { try { fake.kill(); } catch { /* ignore */ } process.exit(0); };
    process.on('SIGINT', bye); process.on('SIGTERM', bye);
    fake.on('exit', bye);
    return;
  }

  // default: run
  // v3.4.6 run-mode flags:
  //   --direct    empty the proxy pool — every bot dials from YOUR ip.
  //               2026-12-21 evidence: the home-IP bot SPAWNED and sat on
  //               the leaderboard 10s+; all four proxy runs (EGIHosting ×2,
  //               Web2Objects, Datacamp "ISP" range) completed the FULL
  //               crypto handshake (7c received) and still ghosted. IP class
  //               is the wall — not geo, not TLS version, not rtt, not timing.
  //   --count N   farm size for this run (overrides config.json "count").
  //               Default (v4.0.1), when donors.json exists: donor count ×
  //               botsPerDonor — bots beyond that wear synthetic identities
  //               and get swept (1008). Add donors to scale, not --count.
  //   --noclone   debug: load donors.json but keep bots on synthetic
  //               identities (the 1008-sweep magnet — see the 12:56 run).
  if (flags.has('direct')) {
    cfg.proxies = [];
    cfg.proxiesFile = '';
    console.log('[hub] --direct: proxy pool EMPTY — every bot dials from your real IP (datacenter/proxy-class exits get ghosted after 7c; the home IP is the proven-good path)');
  }
  if (flags.has('tunnel')) {
    cfg.transport = 'tunnel';
    cfg.proxies = [];
    cfg.proxiesFile = '';
    console.log('[hub] --tunnel: every bot dials THROUGH the browser page (real Chrome TLS + your home IP; proxies ignored; needs the userscript page on gota.io)');
  }
  if (flags.has('noclone')) {
    cfg.cloneFP = false;
    console.log('[hub] --noclone: donors stay loaded but bots run SYNTHETIC identities (1008 sweep risk) — debug only');
  }
  if (flags.has('dial-any')) {
    cfg.dialWarmOnly = false;
    console.log('[hub] --dial-any: bots may probe COLD exits too (v4.3.2 default: only registry-warm exits are dialed — cold dials through business/hosting exits are ~100% join-dropped and burn exit traffic for nothing)');
  }
  const countVal = flagVal('count');
  if (countVal != null) {
    const n = parseInt(countVal, 10);
    if (!Number.isFinite(n) || n < 1) { console.log('[hub] --count needs a positive number (e.g. --count 4)'); return; }
    cfg.count = n;
    console.log(`[hub] --count ${n}: farm size pinned for this run`);
  }
  /*
   * v4.1.3 — account gate. If the proxy account is dead (quota/suspended), every
   * bot would log the same "connect failed via all transports" and the hub would
   * spend a minute retrying nine of them. One SOCKS5 byte answers it, so ask
   * before anything dials.
   */
  const probeFile = cfg.proxiesFile === '' ? null : loadProxyFile(cfg.proxiesFile || 'proxies.txt');
  const probePool = parseProxies((probeFile && probeFile.proxies) || []);
  const probeTarget = probePool[0] || (Array.isArray(cfg.proxies) ? cfg.proxies[0] : null);
  if (probeTarget && !flags.has('skip-proxy-check')) {
    const { probe } = require('./lib/proxy-auth');
    const verdict = await probe(probeTarget, 8000);
    if (!verdict.ok) {
      console.log('');
      console.log('╔══════════════════════════════════════════════════════════════════╗');
      console.log('║  PROXY ACCOUNT UNUSABLE — stopping before any bot dials       ║');
      console.log('╚══════════════════════════════════════════════════════════════════╝');
      console.log(`  gateway : ${probeTarget.host}:${probeTarget.port}`);
      console.log(`  stage   : ${verdict.stage}`);
      console.log(`  detail  : ${verdict.detail}`);
      console.log('');
      console.log('  This is the account, not the code and not your exit IPs.');
      console.log('  Check the geekproxy dashboard (traffic / balance / status), or');
      console.log('  re-issue the credentials in proxies.txt. Nothing in the farm can');
      console.log('  work until that gateway accepts the username/password again.');
      console.log('');
      console.log('  Re-test in one line:');
      console.log('    node -e "require(\'./lib/proxy-auth\').probe(require(\'./lib/manager\').parseProxies(require(\'./lib/manager\').loadProxyFile(\'proxies.txt\').proxies)[0]).then(r=>console.log(r))"');
      console.log('');
      return;
    }
    console.log(`ub] proxy account OK (${verdict.stage}: ${verdict.detail})`);
  }

  /*
   * v4.2.0 — AUTO-WARM. `node server.js` now warms every exit in the pool
   * (config.json proxies + proxies.txt) BEFORE the bots dial, dynamically per
   * proxy: exits whose cf_clearance is still fresh are replayed (boot-warm),
   * exits without one get an NSL solve (~$0.001, success-billed) + wire first.
   * Exits warmed <45 min ago with a live cookie are skipped — rebooting the
   * hub does not re-pay. The bots dial only after this, so every exit has had
   * a genuine boot through it (the 2026-12-26 A/B: warm 105s+ vs no-warm 7.5s
   * ghost).
   *   --no-warm     skip this step (dial whatever the jar has)
   *   --warm-only   warm every exit and exit (no hub, no bots)
   */
  const warmPool = [
    ...parseProxies(cfg.proxies),
    ...(loadProxyFile(cfg.proxiesFile === '' ? '' : (cfg.proxiesFile || 'proxies.txt'))?.proxies || []),
  ];
  if (warmPool.length && !flags.has('no-warm') && cfg.autoWarm !== false) {
    const t0 = Date.now();
    console.log(`ub] auto-warm: ${warmPool.length} exit(s) in the pool — solving + boot-warming each BEFORE the bots dial (--no-warm skips; NSL solves are ~$0.001, only on success) …`);
    // forward the warm flags WITH their values (--only 0,3 / --at-once 4):
    // a plain .filter() drops the bare value token and the child then reads
    // --only with no argument (= whole pool, the 2026-12-26 --only 999 test)
    // v4.3.0: --class-off joins the list (it existed in auto-warm but was
    // never forwarded, so `node server.js --class-off` silently did nothing)
    // v4.3.1: --lean/--no-lean (skip the JS/CSS asset fetches) and
    // --solve-concurrency N (parallel geo+solve lanes) join too
    const WARM_FLAGS = new Set(['--only', '--at-once', '--force', '--solve-off', '--class-off', '--lean', '--no-lean', '--solve-concurrency']);
    const VALUED = new Set(['--only', '--at-once', '--solve-concurrency']);
    const warmArgs = [];
    for (let i = 0; i < argv.length; i++) {
      if (!WARM_FLAGS.has(argv[i])) continue;
      warmArgs.push(argv[i]);
      const nxt = argv[i + 1];
      if (nxt && !nxt.startsWith('--') && VALUED.has(argv[i])) { warmArgs.push(nxt); i++; }
    }
    const code = await new Promise((res) => {
      const child = spawn(process.execPath, [path.join(ROOT, 'tools', 'auto-warm.js'), ...warmArgs], { stdio: 'inherit', cwd: ROOT });
      child.on('exit', res);
      child.on('error', () => res(1));
    });
    console.log(`ub] auto-warm finished in ${Math.round((Date.now() - t0) / 1000)}s (exit code ${code})`);
    if (code !== 0) console.log('ub] ⚠ at least one exit is NOT warm — bots on it will likely ghost after 7c. Details above; retry: node tools/auto-warm.js --force');
    if (flags.has('warm-only')) {
      console.log('ub] --warm-only: exits warmed, hub NOT started. Run node server.js to farm.');
      return;
    }
  } else if (warmPool.length && flags.has('no-warm')) {
    console.log('ub] --no-warm: exits are NOT warmed this run — cold dial risk (the 7.5s ghost A/B).');
  }
  const hub = createHub(cfg, {});

  // v4.3.2: --url <wss://host:port> — HEADLESS FARM TARGET. Without it the
  // farm waits for the userscript to report the game server (the normal
  // browser-driven flow). With it the hub dials the given server immediately
  // through the same handleMsg({t:'server'}) path the userscript/demo use.
  // Purpose: a browserless box (CI, VPS, this sandbox) can run the whole
  // warm → join → hold → round-reset cycle, and the user can pin the farm
  // to a chosen server without opening the game.
  const headlessUrl = flagVal('url');
  if (headlessUrl) {
    console.log(`[hub] --url ${headlessUrl}: headless farm target — dialing now (no userscript needed; the userscript can still override later)`);
    hub.handleMsg({ t: 'server', url: headlessUrl, origin: 'https://gota.io', host: 'gota.io' });
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
