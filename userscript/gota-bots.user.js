// ==UserScript==
// @name         Gota Bots Controller
// @namespace    gota-bots
// @version      4.1.0
// @description  Gota.io bot controller v4.0.0: E = split bots, hold R = feed bots (bots do NOT mirror your space/W anymore — E/R only). Clean control panel: SPAWN / DESPAWN / STOP, live-bots slider, split/feed buttons, exit-health (burned-IP) readout. Under the hood: realm-ladder capture engine (v2.6 lineage), TX census, live crypto self-test with retro-arm, browser tunnels, donor-identity capture for --clone.
// @author       you
// @match        *://gota.io/*
// @match        *://play.gota.io/*
// @match        *://www.gota.io/*
// @run-at       document-start
// @grant        GM_xmlhttpRequest
// @connect      127.0.0.1
// @connect      localhost
// ==/UserScript==

/*
 * v4.1.0 — the panel that cannot be made unclickable. Four lab-reproduced
 * breakers, four fixes (see tools/panel-lab/panel_lab.py — it replays each
 * one and drives the real script with real mouse events):
 *   · PAGE SWALLOWS THE EVENT: a window-capture listener calling
 *     stopImmediatePropagation() leaves the panel visible and 100% dead — our
 *     own listeners never run. FIX: the click ROUTER. A capture-phase listener
 *     on window (registered at document-start, before any page script) looks
 *     at the COORDINATES of every pointerdown/pointerup/click, finds the button
 *     under the point and fires its action. The panel no longer has to receive
 *     the event at all.
 *   · POINTER CAPTURE: setPointerCapture() on pointerdown retargets the click
 *     to <body>. Same router: we read clientX/clientY, not the target.
 *   · FULLSCREEN: anything outside the fullscreen element is not rendered, and
 *     a <canvas> fullscreen element renders NO children at all (that was the
 *     v4.0.1 "fix": it re-parented the panel into the canvas → zero-size).
 *     FIX: the panel is a popover (manual) — the TOP LAYER renders above every
 *     z-index and above the fullscreen element. z-index fallback for old
 *     browsers, and never re-parent into a canvas.
 *   · BODY WIPES: realm games replace document.body, which detached us and
 *     left the panel missing for most of every cycle (1.5s heal vs 1.1s wipe).
 *     FIX: mount on document.documentElement, re-check every 400ms.
 * New in the console: __gotaBotsSandbox.audit() now reports parent, topLayer,
 * topLayerOpen and button count; __gotaBotsSandbox.simulateCoveredClick('SPAWN')
 * drops a click on whatever is REALLY on top of the button and tells you
 * whether the router fired.
 *
 * v4.0.1 — the "it worked before, now not" release. Three fixes from the
 * 12:56 run:
 *   · HUB-SIDE (the big one, in server.js): donors.json now ARMS the bots —
 *     v4.0.0 loaded it but never set cloneFP, so `node server.js` ran every
 *     bot on SYNTHETIC identities → the 1008 "Invalid session" sweeps came
 *     back (that is what killed your run, not cf-clearance — see the reply
 *     for the golden-paste reading). Farm size now defaults to donor count ×
 *     botsPerDonor; bots beyond that wear synthetic (1008 magnet).
 *   · PANEL SELF-HEAL: if the panel is EVER covered, detached (the game's
 *     realm games wipe document.body) or you go fullscreen (panels outside
 *     the fullscreen element are not clickable AT ALL), it repairs itself
 *     every 1.5s and names the offender in the console. Every button click
 *     is echoed to the console — "not clickable" is now provable: run
 *     __gotaBotsSandbox.audit() on the page and read what it says.
 *   · E/R unchanged: E = split bots, hold R = feed bots, your space/W are
 *     yours alone.
 *
 * v4.0.0 — the "make it a real tool" release. Engine unchanged (battle-proven
 * v2.6 realm-ladder + v2.7 census + v2.9.3 retro-arm), controller rebuilt:
 *
 *   · KEYBINDS: E = split the bots, hold R = feed the bots. The old
 *     "follow the master" mirroring (your space/W also moved the bots) is
 *     GONE — your own split/feed keys are yours alone now. The 0xcb/0xd7/0xd8
 *     frames still count toward the TX census (they are ground truth), they
 *     just never trigger bot actions.
 *   · PANEL: status row (hub dot · engine · bots alive/total · spectators ·
 *     exit health) + control row ([−] slider [+] · SPLIT · FEED(hold) ·
 *     SPAWN · DESPAWN · STOP · L-level). Every action gives visible feedback.
 *   · EXIT HEALTH: the hub's burned-IP registry is shown live
 *     (2w·1c·0d·1b = warm/cold/degraded/burned) — burned means quarantined,
 *     the farm will not dial it (see `node server.js exits`).
 *   · Hub address: one localStorage key (gotaBotsHub) now drives BOTH the
 *     ws:// and the http:// fallback (used to be hardcoded to :5000).
 *   · SPAWN/DESPAWN reliability note: the real bug was hub-side — spectator
 *     sessions in a quiet room were stall-killed by a watchdog that only
 *     makes sense for LIVE bots. Fixed in lib/bot.js (v4.0.0): spectators
 *     stay connected until the server closes the socket, so SPAWN always
 *     has live sockets to work with.
 *
 * Ladder (localStorage 'gotaBotsLvl', click the L-chip to cycle):
 *   L0 nothing · L1 top toString · L2 +top append/appendChild wraps &
 *   patchRealm chain (nested toString) · L3 +nested send sniff · L4 +nested
 *   ctor observer · L5 +nested DOM wraps · L6 +MutationObserver · L7 +1s
 *   scanner. Default 0 is fine for normal play (the engine needs L4+ to see
 *   the game's nested-realm WebSocket; if bots connect but "no game" shows,
 *   raise it).
 */

(function () {
  'use strict';

  const IS_TOP = (() => { try { return window.top === window.self; } catch (e) { return false; } })();

  // ------------------------- settings (sandbox side) -------------------------
  const HUB_WS = (() => {
    try { return localStorage.getItem('gotaBotsHub') || 'ws://127.0.0.1:5000'; }
    catch (e) { return 'ws://127.0.0.1:5000'; }
  })();
  // v4.0.0: derive the HTTP fallback from the SAME address (a bumped hub port
  // used to leave the http fallback stuck on :5000)
  const HUB_HTTP = (() => {
    try {
      const u = new URL(HUB_WS.replace(/^ws:/i, 'http:').replace(/^wss:/i, 'https:'));
      return `${u.protocol}//${u.hostname}:${u.port || (u.protocol === 'https:' ? '443' : '80')}`;
    } catch (e) { return 'http://127.0.0.1:5000'; }
  })();
  const KEY_SPLIT = 'KeyE';
  const KEY_FEED = 'KeyR';
  const LVL_KEY = 'gotaBotsLvl';

  function curLevel() {
    try {
      const v = parseInt(localStorage.getItem(LVL_KEY), 10);
      return (v >= 0 && v <= 7) ? v : 0;
    } catch (e) { return 0; }
  }
  try { if (localStorage.getItem(LVL_KEY) === null) localStorage.setItem(LVL_KEY, '0'); } catch (e) { /* ignore */ }

  // ===================================================================
  // 1) PAGE-WORLD ENGINE — injected into EVERY gota frame. ES5-ish, no
  //    backticks, no ${ (it lives inside a String.raw literal).
  //    Identical to the v2.9.3 engine except: master-action mirroring
  //    removed (bots answer to E/R only — see onGameSend tail).
  // ===================================================================
  const PAGE_PAYLOAD = String.raw`
'use strict';
(function () {
  // Only hook gota frames and blank frames — never ads / challenge frames.
  var HOST_OK = false;
  try {
    var hh = String(location.hostname || '');
    var hr = String(location.href || '');
    HOST_OK = /gota\.io$|gota\.mobi$/i.test(hh) || hr === 'about:blank' || hr.indexOf('about:srcdoc') === 0;
  } catch (e) { HOST_OK = false; }
  if (!HOST_OK) return;

  var VERSION = '4.0.0';
  var IS_BLANK = false;
  try {
    var hr2 = String(location.href || '');
    IS_BLANK = hr2 === 'about:blank' || hr2.indexOf('about:srcdoc') === 0;
  } catch (e) {}

  // ---- the ladder ----
  var LEVEL = 0;
  try {
    var __lv = parseInt(localStorage.getItem('gotaBotsLvl'), 10);
    if (__lv >= 0 && __lv <= 7) LEVEL = __lv;
  } catch (e) {}

  // ground-truth toString, captured BEFORE any patch (ours or the game's).
  var REAL_TOSTRING = Function.prototype.toString;

  // cross-engine coordination marker (any engine instance can detect
  // realms/functions already handled by another engine instance and skip).
  var GB = Symbol.for('gotaBotsMark');

  var GAME_URL_RE = /gota\.io|gota\.mobi|\.gota\.|-ip\./i;
  var HUB_URL_RE = /127\.0\.0\.1|localhost/i;

  // ---------------- stealth toString registry ----------------
  // ONE WeakMap shared by every spoof (any realm, any engine); a FRESH
  // spoof function object per realm (cross-realm identity checks see
  // distinct functions, like real natives).
  var NATIVE = new WeakMap();
  function makeSpoof() {
    var spoof = function toString() {
      var src = NATIVE.get(this);
      if (src !== undefined) return src;
      return REAL_TOSTRING.call(this);
    };
    try { Object.defineProperty(spoof, 'name', { value: 'toString' }); } catch (e) {}
    try { Object.defineProperty(spoof, 'length', { value: 0 }); } catch (e) {}
    try { spoof[GB] = 1; } catch (e) {}
    try { NATIVE.set(spoof, REAL_TOSTRING.call(REAL_TOSTRING)); } catch (e) {}
    return spoof;
  }
  function fakeify(fn, original) {
    try { NATIVE.set(fn, REAL_TOSTRING.call(original)); } catch (e) {}
    try {
      var d = Object.getOwnPropertyDescriptor(fn, 'name');
      if (d && d.configurable) Object.defineProperty(fn, 'name', { value: String(original.name || '') });
    } catch (e) {}
    try {
      var dl = Object.getOwnPropertyDescriptor(fn, 'length');
      if (dl && dl.configurable) Object.defineProperty(fn, 'length', { value: original.length | 0 });
    } catch (e) {}
    return fn;
  }
  function defineWrappedValue(obj, name, wrapped) {
    try {
      var d = Object.getOwnPropertyDescriptor(obj, name);
      Object.defineProperty(obj, name, {
        value: wrapped,
        writable: d ? d.writable : true,
        enumerable: d ? d.enumerable : false,
        configurable: d ? d.configurable : true
      });
      return true;
    } catch (e) {
      try { obj[name] = wrapped; return true; } catch (e2) { return false; }
    }
  }
  function patchToStringRealm(win) {
    try {
      var cur = win.Function.prototype.toString;
      if (cur && cur[GB]) return false;          // already spoofed (any engine)
      var spoof = makeSpoof();
      win.Function.prototype.toString = spoof;
      return true;
    } catch (e) { return false; }
  }

  // ---------------- telemetry ----------------
  var T = { realms: 1, iframes: 0, consts: 0, frames: 0, lastUrl: null, otherUrls: 0, lastErr: '', census: [] };
  var statsTimer = 0;

  function post(m) {
    try { window.top.postMessage({ __gotaBots: 1, m: m }, '*'); }
    catch (e) { try { window.postMessage({ __gotaBots: 1, m: m }, '*'); } catch (e2) {} }
  }
  function snap() {
    return {
      lvl: LEVEL, realms: T.realms, iframes: T.iframes, consts: T.consts, frames: T.frames,
      txOps: TXOPS,
      lastUrl: T.lastUrl, otherUrls: T.otherUrls, lastErr: T.lastErr, census: T.census
    };
  }
  function postStats() { try { post({ t: 'stats', s: snap() }); } catch (e) {} }
  function scheduleStats() {
    if (statsTimer) return;
    statsTimer = setTimeout(function () { statsTimer = 0; postStats(); }, 500);
  }
  try {
    window.addEventListener('error', function (ev) {
      try { T.lastErr = String((ev && ev.message) || '').slice(0, 120); scheduleStats(); } catch (e) {}
    });
  } catch (e) {}

  // ---------------- game frame interception ----------------
  var lastGameUrl = null;
  var otherUrls = [];
  var TXOPS = {};   // opcode -> count of game TX frames seen (census)
  var TXHEXED = {}; // opcode -> last hex forwarded to the hub

  function isHubUrl(u) { return HUB_URL_RE.test(u); }
  function isGameUrl(u) { return !isHubUrl(u) && GAME_URL_RE.test(u); }

  function toU8(data) {
    // STRUCTURAL, not instanceof: the game builds frames with the C realm's
    // own constructors (it captured C.String.fromCharCode etc.), so buffers
    // can be foreign-realm objects where instanceof fails.
    try {
      if (data && data.constructor && String(data.constructor.name) === 'ArrayBuffer') {
        return new Uint8Array(data);
      }
      if (data && typeof data.byteOffset === 'number' && typeof data.byteLength === 'number'
          && data.buffer && String(data.buffer.constructor && data.buffer.constructor.name) === 'ArrayBuffer') {
        return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
      }
    } catch (e) {}
    return null;
  }

  function hexPreview(u8, n) {
    var s = '';
    for (var i = 0; i < Math.min(u8.length, n); i++) s += u8[i].toString(16).padStart(2, '0') + ' ';
    return s;
  }

  function onGameConnect(url) {
    // normalize: the ctor observer sees the raw ctor arg ("wss://h:1504"),
    // the send sniffer sees the browser-normalized ws.url ("wss://h:1504/") —
    // same server, one string. Without this the hub re-restarts the farm on
    // every join (it did, in the 2026-12-16 live log).
    var u = String(url || '').replace(/\/+$/, '');
    if (!u) return;
    if (isHubUrl(u)) return;
    if (!isGameUrl(u)) {
      if (otherUrls.indexOf(u) < 0) { otherUrls.push(u); T.otherUrls = otherUrls.length; }
      return;
    }
    if (u === lastGameUrl) return; // same server — not a change
    lastGameUrl = u;
    T.lastUrl = u;
    TXOPS = {}; TXHEXED = {};     // fresh connection — fresh census
    // relay the real browser identity so the bots' WS upgrades and
    // fingerprints match the environment a real client on this machine has
    var ua = '';
    try { ua = navigator.userAgent || ''; } catch (e) { ua = ''; }
    post({
      t: 'server', url: u, origin: location.origin, host: location.hostname,
      ua: ua,
      lang: (navigator.language || 'en-US'),
      platform: (navigator.platform || 'Win32'),
    });
  }

  function onGameSend(ws, data) {
    var game = false;
    try {
      var u = String(ws && ws.url || '').replace(/\/+$/, '');
      if (!u || isHubUrl(u)) return;
      if (!isGameUrl(u)) return;
      game = true;
      if (u !== lastGameUrl) onGameConnect(u);
    } catch (e) { return; }

    var u8 = toU8(data);
    if (!u8 || !u8.length) return;
    T.frames++;
    scheduleStats(); // debounced 500ms — bursts coalesce, HUD stays live
    if (window.__gotaBots && window.__gotaBots.logFrames) {
      console.log('[gota-bots] frame ' + u8.length + 'B  ' + hexPreview(u8, 12));
    }
    if (!game) return;

    var op = u8[0];

    // TX census — count every game opcode, and forward the first (or any
    // CHANGED) frame of each non-mouse opcode to the hub as hex. That is the
    // real client's own join sequence — its genuine 7d fingerprint, e2,
    // join frame, pings — ground truth for what the bots must imitate.
    // Mouse (0x10) is high-frequency and relayed live below instead.
    TXOPS[op] = (TXOPS[op] || 0) + 1;
    if (op !== 0x10 && u8.length <= 1400) {
      var hx = '';
      for (var hi = 0; hi < u8.length; hi++) hx += (u8[hi] < 16 ? '0' : '') + u8[hi].toString(16);
      if (TXHEXED[op] !== hx) {
        TXHEXED[op] = hx;
        post({ t: 'tx', op: op, n: u8.length, hx: hx });
      }
      // self-test retro-arm: remember the browser's OWN 7B answer and e2
      // version-proof (they go out same-tick right after each 7A, so they
      // pair with the latest captured challenge). If the hub restarts after
      // the browser already joined, the retro-arm replays all three and the
      // hub's live crypto verdicts print anyway.
      if (op === 0x7b) SELFTEST.tx7b = hx;
      if (op === 0xe2) SELFTEST.txe2 = hx;
    }

    // v4.0.0: master-action mirroring REMOVED (0xcb split / 0xd7 feed-start
    // / 0xd8 feed-stop used to trigger the bots too). The bots answer ONLY
    // to the E/R keybinds now — your space and W are yours. The frames still
    // count toward the census above (they remain ground truth).
    if (op === 0x10 && u8.length >= 9) {
      var dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
      post({ t: 'mouse', x: dv.getInt32(1, true), y: dv.getInt32(5, true) });
    }
  }

  // ---------------- RX sniff: the browser's own 7A challenge ----------------
  // Attached as an extra passive 'message' listener on the instance the game
  // constructs (HookedWS below) — the game's own handlers are untouched, and
  // listener lists are not page-introspectable. Only 0x7a frames (the
  // challenge) are forwarded; the hub then verifies our solver against what
  // the CURRENT server build expects — a live crypto self-test on every join.
  function onGameRx(ws, data) {
    try {
      var u = String(ws && ws.url || '');
      if (!isGameUrl(u)) return;
      var u8 = toU8(data);
      if (u8) { postRx7a(u8); return; }
      if (data && typeof data.arrayBuffer === 'function' && data.size >= 2 && data.size < 600) {
        data.arrayBuffer().then(function (ab) { try { var b = toU8(ab); if (b) postRx7a(b); } catch (e) {} });
      }
    } catch (e) {}
  }
  // cache for the retro-arm: the latest browser 7A + the browser's own
  // answers to it. Survives hub restarts within the page's lifetime — a hub
  // that (re)connects gets the pair and can run the live self-test even
  // though it never saw the join live.
  var SELFTEST = { last7a: null, last7aAt: 0, tx7b: null, txe2: null };

  function postRx7a(u8) {
    if (!u8 || !u8.length || u8[0] !== 0x7a) return;
    var hx = '';
    for (var i = 0; i < u8.length; i++) hx += (u8[i] < 16 ? '0' : '') + u8[i].toString(16);
    SELFTEST.last7a = hx;
    SELFTEST.last7aAt = Date.now();
    SELFTEST.tx7b = null; // fresh challenge: its answers re-pair as they go out
    SELFTEST.txe2 = null;
    post({ t: 'rx7a', hx: hx });
  }

  // ---------------- WS send sniff (nested realms; marker-guarded) ----------------
  function installSendSniff(win) {
    var RealWS;
    try { RealWS = win.WebSocket; } catch (e) { return false; }
    if (!RealWS || !RealWS.prototype) return false;
    var origSend = RealWS.prototype.send;
    if (typeof origSend !== 'function') return false;
    try { if (origSend[GB]) return true; } catch (e) { return false; } // already sniffed
    var wrappedSend = function send(data) {
      try { onGameSend(this, data); } catch (e) {}
      return Reflect.apply(origSend, this, arguments);
    };
    fakeify(wrappedSend, origSend);
    try { wrappedSend[GB] = 1; } catch (e) {}
    if (!defineWrappedValue(RealWS.prototype, 'send', wrappedSend)) return false;
    return true;
  }

  // ---------------- WS constructor observer (nested realms) ----------------
  // The game does C = P.contentWindow then j = C.WebSocket then class De extends j.
  // If patchRealm(C) ran BEFORE that capture, j is THIS observer and every
  // construction reports the game server URL at connect time.
  function installConstructorObserver(win) {
    var RealWS;
    try { RealWS = win.WebSocket; } catch (e) { return false; }
    if (typeof RealWS !== 'function') return false;
    try { if (RealWS[GB]) return true; } catch (e) { return false; } // already observed
    function HookedWS(url, protocols) {
      var nt = new.target || HookedWS;
      var inst = Reflect.construct(RealWS, arguments, nt);
      try { T.consts++; onGameConnect(url); scheduleStats(); } catch (e) {}
      try { inst.addEventListener('message', function (ev) { onGameRx(inst, ev.data); }); } catch (e) {}
      return inst;
    }
    HookedWS.prototype = RealWS.prototype;
    fakeify(HookedWS, RealWS);
    try { HookedWS[GB] = 1; } catch (e) {}
    if (!defineWrappedValue(win, 'WebSocket', HookedWS)) return false;
    return true;
  }

  // ---------------- DOM insertion wraps (append + appendChild ONLY) ----------------
  // These two are the game's actual insertion path (top .append(g) at 3188;
  // y-realm appendChild for the nested P). Wrapping them sweeps iframes
  // synchronously. Everything else (innerHTML setters, contentWindow getters,
  // insertBefore/replaceChild/...) is deliberately NOT touched: those are the
  // surfaces the game's integrity product checks (L(K) checks the TOP
  // contentWindow getter).
  function wrapInsertMethods(win) {
    var did = 0;
    try {
      var Ep = win.Element.prototype;
      var origAppend = Ep.append;
      if (typeof origAppend === 'function') {
        try { if (origAppend[GB]) { did |= 1; } else {
          var wrapAppend = function append() {
            var r = Reflect.apply(origAppend, this, arguments);
            try { sweepArgs(arguments, null); } catch (e) {}
            return r;
          };
          fakeify(wrapAppend, origAppend);
          wrapAppend[GB] = 1;
          if (defineWrappedValue(Ep, 'append', wrapAppend)) did |= 2;
        } } catch (e) {}
      }
    } catch (e) {}
    try {
      var Np = win.Node.prototype;
      var origAC = Np.appendChild;
      if (typeof origAC === 'function') {
        try { if (origAC[GB]) { did |= 4; } else {
          var wrapAC = function appendChild() {
            var r = Reflect.apply(origAC, this, arguments);
            try { sweepArgs(arguments, null); } catch (e) {}
            return r;
          };
          fakeify(wrapAC, origAC);
          wrapAC[GB] = 1;
          if (defineWrappedValue(Np, 'appendChild', wrapAC)) did |= 8;
        } } catch (e) {}
      }
    } catch (e) {}
    return did;
  }

  // ---------------- realm patcher — THE CHAIN ----------------
  // Full treatment per realm, level-gated. Called synchronously from the
  // DOM-insert sweeps, so a realm is patched BEFORE the game reads the next
  // level's natives out of it.
  var patchedRealms = new WeakSet();
  function patchRealm(win) {
    if (!win) return;
    try { if (win === window) return; } catch (e) { return; }
    try { if (patchedRealms.has(win)) return; } catch (e) { return; }
    try { patchedRealms.add(win); } catch (e) { return; }
    try {
      var fresh = patchToStringRealm(win);        // L2+ — BEFORE anything captures toString
      if (LEVEL >= 3) installSendSniff(win);       // L3+ — frames
      if (LEVEL >= 4) installConstructorObserver(win); // L4+ — URL at connect
      if (LEVEL >= 5) wrapInsertMethods(win);      // L5+ — chain continuation (y -> C)
      if (fresh) T.realms++;
      scheduleStats();
    } catch (e) {
      try { T.lastErr = 'patchRealm:' + String(e && e.message).slice(0, 100); } catch (e2) {}
    }
  }

  // ---------------- sweeps ----------------
  function iframeWindowOf(el) {
    try { return el.contentWindow; } catch (e) { return null; }
  }
  function sweepNode(node) {
    if (!node || node.nodeType !== 1) return;
    try { if (node.tagName === 'IFRAME') patchRealm(iframeWindowOf(node)); } catch (e) {}
  }
  function sweepSubtree(root) {
    sweepNode(root);
    try {
      if (root && root.nodeType === 1 && typeof root.querySelectorAll === 'function') {
        var fr = root.querySelectorAll('iframe');
        for (var i = 0; i < fr.length; i++) sweepNode(fr[i]);
      }
    } catch (e) {}
  }
  function sweepArgs(args, onlyPos) {
    for (var i = 0; i < args.length; i++) {
      if (onlyPos != null && i !== onlyPos) continue;
      sweepSubtree(args[i]);
    }
  }

  function armObserver() {
    var boot = function () {
      try {
        var mo = new MutationObserver(function (muts) {
          for (var i = 0; i < muts.length; i++) {
            var added = muts[i].addedNodes;
            for (var j = 0; j < added.length; j++) sweepSubtree(added[j]);
          }
        });
        mo.observe(document.documentElement || document, { childList: true, subtree: true });
      } catch (e) {}
    };
    if (document.documentElement) boot(); else setTimeout(armObserver, 50);
  }

  function scanRealms(doc, depth) {
    if (!doc || depth > 4) return;
    try {
      var fr = doc.querySelectorAll('iframe');
      if (depth === 0) T.iframes = fr.length;
      for (var i = 0; i < fr.length; i++) {
        var w = iframeWindowOf(fr[i]);
        patchRealm(w);
        var d = null;
        try { d = w && w.document; } catch (e) {}
        if (d) scanRealms(d, depth + 1);
      }
    } catch (e) {}
  }

  // ---------------- census (read-only, ALL levels) ----------------
  var CENSUS = [];
  function realmFlags(win) {
    try {
      var u = '(cross-origin)';
      try { u = String(win.location.href); } catch (e1) {}
      var sN = -1, tN = -1, wsName = '', ours = 0;
      try {
        var WSx = win.WebSocket;
        wsName = String(WSx && WSx.name || '');
        if (WSx && WSx[GB]) ours |= 4;
        var send = WSx && WSx.prototype && WSx.prototype.send;
        if (typeof send === 'function') {
          if (send[GB]) ours |= 1;
          sN = REAL_TOSTRING.call(send).indexOf('[native code]') >= 0 ? 1 : 0;
        }
      } catch (e2) {}
      try {
        var tsF = win.Function.prototype.toString;
        if (typeof tsF === 'function') {
          if (tsF[GB]) ours |= 2;
          tN = REAL_TOSTRING.call(tsF).indexOf('[native code]') >= 0 ? 1 : 0;
        }
      } catch (e3) {}
      var pr = 0;
      try { if (patchedRealms.has(win)) pr = 1; } catch (e4) {}
      if (u.length > 48) u = u.slice(0, 48);
      return { u: u, s: sN, t: tN, o: ours, p: pr, n: wsName };
    } catch (e) { return { u: '(err)', s: -1, t: -1, o: 0, p: 0, n: '' }; }
  }
  function visitRealm(win, depth, out) {
    if (!win || depth > 3 || out.length >= 10) return;
    out.push(realmFlags(win));
    try {
      var n = win.frames.length;
      for (var i = 0; i < n; i++) visitRealm(win.frames[i], depth + 1, out);
    } catch (e) {}
  }
  function censusTick() {
    var out = [];
    try { visitRealm(window, 0, out); } catch (e) {}
    CENSUS = out;
    T.census = out;
    scheduleStats();
  }

  // ---------------- boot (this realm) ----------------
  // TOP gota realm: toString spoof + append/appendChild wraps ONLY
  // (companion-proven surface — the game's L(K)/X/ce checks see natives).
  // BLANK realms (the hidden iframes): additionally send sniff + ctor
  // observer (backstop if the top engine's chain somehow missed them —
  // all installs are marker-guarded, so they no-op when already handled).
  if (LEVEL >= 1) patchToStringRealm(window);
  if (LEVEL >= 2) wrapInsertMethods(window);
  if (IS_BLANK) {
    if (LEVEL >= 3) installSendSniff(window);
    if (LEVEL >= 4) installConstructorObserver(window);
  }
  if (LEVEL >= 6) armObserver();
  censusTick();
  setInterval(function () { try { censusTick(); } catch (e) {} }, 2000);
  if (LEVEL >= 7) {
    setInterval(function () { try { scanRealms(document, 0); scheduleStats(); } catch (e) {} }, 1000);
  }

  // page-console debug handle (page world — this is the one you can call!)
  window.__gotaBots = {
    version: VERSION,
    logFrames: false,
    get level() { return LEVEL; },
    get gameUrl() { return lastGameUrl; },
    get frames() { return T.frames; },
    txOps: function () { return TXOPS; },
    otherUrls: otherUrls,
    stats: function () { return snap(); },
    census: function () { return CENSUS.slice(); },
    rescan: function () { scanRealms(document, 0); },
    patchRealm: patchRealm
  };

  window.addEventListener('message', function (ev) {
    try {
      var d = ev.data;
      if (d && d.__gotaBotsAsk === 1) {
        if (lastGameUrl) {
          post({ t: 'server', url: lastGameUrl, origin: location.origin, host: location.hostname });
        }
        postStats();
      }
    } catch (e) {}
  });

  post({ t: '__ping', v: VERSION, url: location.href });
})();
`;

  // ===================================================================
  // 2) INJECT the engine into THIS frame's page world (document-start)
  // ===================================================================
  let pageEngine = false;
  let injectFail = false;
  let lastStats = null;

  function injectPage() {
    try {
      const s = document.createElement('script');
      s.textContent = PAGE_PAYLOAD;
      const root = document.documentElement || document.head;
      if (!root) return false;
      root.appendChild(s);
      s.remove();
      return true;
    } catch (e) { return false; }
  }
  (function bootInject() {
    if (document.documentElement || document.head) {
      injectPage();
    } else {
      setTimeout(bootInject, 5);
    }
  })();

  // Frames: engine only — no UI, no hub.
  if (!IS_TOP) return;

  setTimeout(() => { if (!pageEngine) { injectFail = true; setHud(); } }, 2500);

  // ===================================================================
  // 3) BRIDGE — engines (page worlds) → sandbox (top) → hub
  // ===================================================================
  let lastGameUrl = null;
  const frameStats = new Map();

  function mergedStats() {
    const out = { lvl: -1, realms: 0, iframes: 0, consts: 0, frames: 0, census: null, lastUrl: null, lastErr: '', engines: 0, txOps: null };
    const tx = {};
    for (const s of frameStats.values()) {
      out.lvl = Math.max(out.lvl, s.lvl != null ? s.lvl : -1);
      out.realms = Math.max(out.realms, s.realms || 0);
      out.iframes = Math.max(out.iframes, s.iframes || 0);
      out.consts += s.consts || 0;
      out.frames += s.frames || 0;
      if (s.txOps) for (const k in s.txOps) tx[k] = (tx[k] || 0) + s.txOps[k];
      if (s.lastUrl) out.lastUrl = s.lastUrl;
      if (s.lastErr) out.lastErr = s.lastErr;
      if (!out.census && s.census && s.census.length) out.census = s.census;
      out.engines++;
    }
    out.txOps = tx;
    return out;
  }

  window.addEventListener('message', (ev) => {
    let d;
    try { d = ev.data; } catch (e) { return; }
    if (!d || typeof d !== 'object' || d.__gotaBots !== 1) return;
    const m = d.m;
    if (!m || typeof m !== 'object') return;
    if (m.t === '__ping') { pageEngine = true; injectFail = false; setHud(); return; }
    if (m.t === 'stats') {
      try { frameStats.set(ev.source, m.s); } catch (e) { /* keep going */ }
      lastStats = mergedStats();
      setHud();
      return;
    }
    if (m.t === 'server') { lastGameUrl = m.url; deliver(m); return; }
    deliver(m);
  });

  const askEngine = () => {
    try { window.postMessage({ __gotaBotsAsk: 1 }, '*'); } catch (e) {}
    try {
      for (let i = 0; i < window.frames.length; i++) {
        try { window.frames[i].postMessage({ __gotaBotsAsk: 1 }, '*'); } catch (e) { /* cross-origin */ }
      }
    } catch (e) {}
  };
  setInterval(askEngine, 7000);

  // TX census → hub: every 15s push the per-opcode TX counts of the REAL
  // client (what it actually sends post-join — cadence ground truth).
  setInterval(() => {
    try {
      if (!lastStats || !lastStats.txOps) return;
      const ops = lastStats.txOps;
      let n = 0;
      for (const k in ops) n++;
      if (!n) return;
      deliver({ t: 'txcensus', ops, frames: lastStats.frames || 0 });
    } catch (e) { /* ignore */ }
  }, 15000);

  // ===================================================================
  // 4) HUB TRANSPORT (ws + GM_xmlhttpRequest fallback)
  // ===================================================================
  let hubWs = null;
  let hubOk = false;
  let httpOk = false;
  let lastStatus = null;

  function deliver(obj) {
    if (hubWs && hubWs.readyState === 1) {
      try { hubWs.send(JSON.stringify(obj)); return; } catch (e) { /* fall through */ }
    }
    httpPost(obj);
  }

  function connectHub() {
    try {
      hubWs = new WebSocket(HUB_WS);
    } catch (e) { setTimeout(connectHub, 3000); return; }
    hubWs.binaryType = 'arraybuffer';
    hubWs.onopen = () => {
      hubOk = true; setHud(); deliver({ t: 'status' }); askEngine();
      // retro-arm: the live crypto self-test only armed when the hub SAW the
      // browser's 7A + answers live. If the hub started (or restarted) after
      // this browser already joined, replay the cached challenge + answers
      // so the verdict lines still print. Join again (leave to menu → play)
      // to arm a FRESH one.
      try {
        var age = Date.now() - SELFTEST_CACHE.last7aAt;
        if (SELFTEST_CACHE.last7a && age < 10 * 60 * 1000) {
          deliver({ t: 'rx7a', hx: SELFTEST_CACHE.last7a, replay: 1, age: Math.round(age / 1000) });
          if (SELFTEST_CACHE.tx7b) deliver({ t: 'tx', op: 0x7b, n: SELFTEST_CACHE.tx7b.length / 2, hx: SELFTEST_CACHE.tx7b });
          if (SELFTEST_CACHE.txe2) deliver({ t: 'tx', op: 0xe2, n: SELFTEST_CACHE.txe2.length / 2, hx: SELFTEST_CACHE.txe2 });
        }
      } catch (e) {}
    };
    hubWs.onclose = () => { hubOk = false; setHud(); setTimeout(connectHub, 3000); };
    hubWs.onerror = () => { hubOk = false; setHud(); };
    hubWs.onmessage = (ev) => {
      let m = null;
      try { m = JSON.parse(ev.data); } catch (e) { return; }
      if (!m || typeof m.t !== 'string') return;
      // ---- bot tunnels: the hub asks THIS browser to open the bots' game
      // sockets (real Chrome TLS + upgrade headers + cookies by construction).
      // The engine's WS hooks are nested-realm only, so these top-realm
      // sockets never pollute the census.
      if (m.t === 'tn-open') return tunOpen(m);
      if (m.t === 'tn-send') return tunSend(m);
      if (m.t === 'tn-close') return tunClose(m);
      if (m.t === 'status') { lastStatus = m; setHud(); }
    };
  }

  // the retro-arm cache mirrors the engine's SELFTEST (page world) — the
  // sandbox sees its 'tx' relays and keeps its own copy, because a page
  // reload wipes the page-world state but the hub reconnect can still happen
  // within THIS sandbox's lifetime.
  let SELFTEST_CACHE = { last7a: null, last7aAt: 0, tx7b: null, txe2: null };
  window.addEventListener('message', (ev) => {
    try {
      const d = ev.data;
      if (!d || d.__gotaBots !== 1 || !d.m) return;
      const m = d.m;
      if (m.t === 'rx7a' && m.hx) { SELFTEST_CACHE.last7a = m.hx; SELFTEST_CACHE.last7aAt = Date.now(); SELFTEST_CACHE.tx7b = null; SELFTEST_CACHE.txe2 = null; }
      if (m.t === 'tx' && m.op === 0x7b) SELFTEST_CACHE.tx7b = m.hx;
      if (m.t === 'tx' && m.op === 0xe2) SELFTEST_CACHE.txe2 = m.hx;
    } catch (e) {}
  });

  // ===================================================================
  // 4b) BOT TUNNELS — browser-owned sockets for the hub's bots
  // ===================================================================
  let tunnels = {}; // id -> { ws, lim }

  function tunRelay(m) {
    if (hubWs && hubWs.readyState === 1) { try { hubWs.send(JSON.stringify(m)); } catch (e) {} }
  }

  function tunOpen(m) {
    const id = m.id;
    try {
      const s = new WebSocket(String(m.url || ''));
      s.binaryType = 'arraybuffer';
      tunnels[id] = { ws: s, lim: {} };
      s.onopen = () => tunRelay({ t: 'tn-opened', id, ok: 1 });
      s.onclose = (ev) => { delete tunnels[id]; tunRelay({ t: 'tn-closed', id, code: ev.code || 0, reason: String(ev.reason || '') }); };
      s.onerror = () => {}; // onclose follows
      s.onmessage = (ev) => tunRx(id, ev.data);
    } catch (e) {
      tunRelay({ t: 'tn-opened', id, ok: 0, err: String((e && e.message) || e) });
    }
  }

  function tunRx(id, data) {
    try {
      const tn = tunnels[id]; if (!tn) return;
      if (!(data instanceof ArrayBuffer)) {
        // Blob from some servers — convert, then retry once
        if (data && typeof data.arrayBuffer === 'function') {
          data.arrayBuffer().then((ab) => tunRx(id, ab)).catch(() => {});
        }
        return;
      }
      const u8 = new Uint8Array(data);
      if (!u8.length) return;
      const op = u8[0];
      // firehose ops (world 0x02 / stream 0xF0 / board 0x31): 2/s is plenty —
      // the hub's watchdog only needs a heartbeat, full world state stays here
      if (op === 0x02 || op === 0xf0 || op === 0x31) {
        const now = Date.now();
        if (tn.lim[op] && now - tn.lim[op] < 500) return;
        tn.lim[op] = now;
      }
      let hx = '';
      for (let i = 0; i < u8.length; i++) hx += (u8[i] < 16 ? '0' : '') + u8[i].toString(16);
      tunRelay({ t: 'tn-rx', id, hx });
    } catch (e) {}
  }

  function tunSend(m) {
    const tn = tunnels[m.id]; if (!tn) return;
    try {
      const hx = String(m.hx || '').replace(/[^0-9a-fA-F]/g, '');
      if (!hx || hx.length % 2) return;
      const u8 = new Uint8Array(hx.length / 2);
      for (let i = 0; i < u8.length; i++) u8[i] = parseInt(hx.substr(i * 2, 2), 16);
      tn.ws.send(u8);
    } catch (e) {}
  }

  function tunClose(m) {
    const tn = tunnels[m.id]; if (!tn) return;
    delete tunnels[m.id];
    try { tn.ws.close(); } catch (e) {}
  }

  function httpPost(obj) {
    const body = JSON.stringify(obj);
    if (typeof GM_xmlhttpRequest === 'function') {
      GM_xmlhttpRequest({
        method: 'POST', url: HUB_HTTP + '/msg', data: body,
        headers: { 'Content-Type': 'application/json' }, timeout: 2000,
        onload: () => { httpOk = true; },
        onerror: () => { httpOk = false; },
        ontimeout: () => { httpOk = false; },
      });
    } else {
      fetch(HUB_HTTP + '/msg', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body })
        .then(() => { httpOk = true; })
        .catch(() => { httpOk = false; });
    }
  }

  function pollStatus() {
    const grab = (cb) => {
      if (typeof GM_xmlhttpRequest === 'function') {
        GM_xmlhttpRequest({
          method: 'GET', url: HUB_HTTP + '/status', timeout: 2000,
          onload: (r) => { try { cb(JSON.parse(r.responseText)); } catch (e) { /* bad json */ } },
          onerror: () => { httpOk = false; }, ontimeout: () => { httpOk = false; },
        });
      } else {
        fetch(HUB_HTTP + '/status').then((r) => r.json()).then(cb).catch(() => { httpOk = false; });
      }
    };
    grab((st) => { httpOk = true; if (!hubOk) { lastStatus = st; setHud(); } });
  }

  // ===================================================================
  // 5) KEYBINDS — E = split the bots, hold R = feed the bots. ONLY these.
  //    Your own space/W never reach the bots (v4.0.0 removed the mirroring).
  // ===================================================================
  function inEditable(el) {
    if (!el) return false;
    const tag = String(el.tagName || '').toUpperCase();
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable;
  }

  let feedHeld = false;
  const sendSplit = () => { deliver({ t: 'split' }); toast('SPLIT → bots'); };
  const sendFeed = (down) => {
    if (feedHeld === down) return;
    feedHeld = down;
    deliver({ t: 'feed', down });
    toast(down ? 'FEED ● holding (release R)' : 'FEED released');
    setHud();
  };

  window.addEventListener('keydown', (e) => {
    if (e.repeat || e.altKey || e.ctrlKey || e.metaKey || inEditable(e.target)) return;
    if (e.code === KEY_SPLIT) sendSplit();
    if (e.code === KEY_FEED) sendFeed(true);
  }, true);

  window.addEventListener('keyup', (e) => {
    if (e.altKey || e.ctrlKey || e.metaKey || inEditable(e.target)) return;
    if (e.code === KEY_FEED) sendFeed(false);
  }, true);

  // ===================================================================
  // 6) PANEL — two rows, everything clickable gives feedback.
  //
  //    row 1 (status):  ● hub · engine · bots a/t · spec n · exits w/c/d/b · L
  //    row 2 (control): [−] ══════ [+] live/t · SPLIT · FEED(hold) · SPAWN ·
  //                      DESPAWN · STOP
  // ===================================================================
  let panel = null;
  let statusRow = null;
  let controlRow = null;
  let sliderEl = null;
  let liveLabel = null;
  let dotEl = null;
  let botsEl = null;
  let specEl = null;
  let exitsEl = null;
  let lvlEl = null;
  let feedChip = null;
  let lastTotal = 0;
  let sliderTimer = 0;

  const PANEL_CSS = [
    'position:fixed', 'inset:auto', 'top:6px', 'left:50%', 'right:auto', 'bottom:auto',
    'margin:0', 'transform:translateX(-50%)',
    'z-index:2147483647', 'pointer-events:auto',
    'background:rgba(18,20,24,0.88)', 'color:#e8e8e8',
    'font:12px/1.45 Consolas,Menlo,monospace',
    'padding:6px 10px', 'border-radius:10px',
    'border:1px solid rgba(255,255,255,0.14)',
    'box-shadow:0 2px 14px rgba(0,0,0,0.35)',
    'display:flex', 'flex-direction:column', 'gap:5px',
    'user-select:none', 'width:max-content', 'height:auto', 'overflow:visible',
  ].join(';');

  const BTN_CSS = 'cursor:pointer;padding:3px 9px;border-radius:6px;' +
    'border:1px solid rgba(255,255,255,0.22);user-select:none;white-space:nowrap;' +
    'transition:background 120ms';

  /*
   * ---- v4.1 CLICK ROUTER -------------------------------------------------
   * A fixed div with max z-index is NOT enough. Three real pages kill it while
   * leaving it perfectly visible:
   *   · a listener on WINDOW capture that calls stopImmediatePropagation() —
   *     our own listeners never run, the click evaporates;
   *   · setPointerCapture() on pointerdown — the click retargets to <body>;
   *   · fullscreen — anything outside the fullscreen element is not rendered.
   * So we stop relying on the panel receiving events at all. A capture-phase
   * listener on WINDOW (registered at document-start, i.e. before any page
   * script) looks at the COORDINATES of every pointerdown/pointerup/click,
   * finds the button under the point and fires its action. If the panel is on
   * top the event's target is inside it and we step aside (the normal listener
   * does the work); if something covers the panel, we still fire.
   */
  const GB_BTNS = [];            // {el, press, release, click}
  let gbPressEl = null;
  let gbLastPress = { el: null, at: 0 };

  function gbButtonAt(x, y) {
    for (let i = 0; i < GB_BTNS.length; i++) {
      const b = GB_BTNS[i];
      const r = b.el.getBoundingClientRect();
      if (r.width && r.height && x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return b;
    }
    return null;
  }

  function gbFlash(el) {
    try {
      el.style.background = 'rgba(80,220,120,0.5)';
      setTimeout(() => { el.style.background = 'transparent'; }, 180);
    } catch (e) { /* ignore */ }
  }

  function gbLog(label) {
    try { console.log('[gota-bots] ' + label + ' — ' + (hubOk ? 'hub ws' : (httpOk ? 'hub http' : 'HUB OFFLINE (run node server.js)'))); } catch (e) { /* ignore */ }
  }

  function gbRouter(kind, ev) {
    try {
      if (!panel || !panel.isConnected) return;
      if (typeof ev.clientX !== 'number' || typeof ev.clientY !== 'number') return;
      const b = gbButtonAt(ev.clientX, ev.clientY);
      if (kind === 'up') {
        if (gbPressEl && (!b || b.el === gbPressEl)) {
          const pb = GB_BTNS.filter((x) => x.el === gbPressEl)[0];
          gbPressEl = null;
          if (pb && pb.release) pb.release();
        }
        return;
      }
      if (!b) return;
      // single source of truth: the router owns every click that lands on a
      // button, whether or not the panel was the event's target. The button's
      // own listener checks this flag and stands down (it stays as the
      // keyboard/assistive-tech fallback, where clientX/Y are 0 and miss).
      ev.__gbRouted = 1;
      try { ev.preventDefault(); } catch (e) { /* ignore */ }
      const now = Date.now();
      if (gbLastPress.el === b.el && now - gbLastPress.at < 120) return; // same physical press (pointerdown + mousedown)
      if (kind === 'click' && gbLastPress.el === b.el && now - gbLastPress.at < 900) return; // already fired on press
      gbLastPress = { el: b.el, at: now };
      gbFlash(b.el);
      gbLog(b.el.textContent.trim() + ' pressed');
      if (kind === 'down') {
        gbPressEl = b.el;
        if (b.press) b.press();
      } else if (b.click) {
        b.click();
      }
    } catch (e) { /* ignore */ }
  }

  ['pointerdown', 'mousedown'].forEach((t) => {
    window.addEventListener(t, (ev) => gbRouter('down', ev), true);
  });
  window.addEventListener('click', (ev) => gbRouter('click', ev), true);
  ['pointerup', 'mouseup'].forEach((t) => {
    window.addEventListener(t, (ev) => gbRouter('up', ev), true);
  });

  function mkBtn(label, title, fn, opt) {
    const b = document.createElement('span');
    b.textContent = label;
    b.title = title;
    b.style.cssText = BTN_CSS + ';pointer-events:auto';
    b.setAttribute('data-gb', '1');
    const act = (opt && typeof opt === 'object') ? opt : { press: fn, click: fn };
    GB_BTNS.push({ el: b, press: act.press || null, release: act.release || null, click: act.click || null });
    b.addEventListener('mouseenter', () => { b.style.background = 'rgba(255,255,255,0.14)'; });
    b.addEventListener('mouseleave', () => { b.style.background = 'transparent'; });
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      if (e.__gbRouted) return; // the router already fired this one
      gbLog(label + ' clicked');
      gbFlash(b);
      if (act.click) act.click();
    });
    return b;
  }

  function mkChip() {
    const c = document.createElement('span');
    c.style.cssText = 'white-space:nowrap';
    return c;
  }

  // ---- v4.1 top layer: a popover renders ABOVE every z-index on the page ----
  // (and above the fullscreen element), so "a later div with the same max
  // z-index won the stacking tie" and "we are outside the fullscreen element"
  // stop being problems at all. Falls back to z-index if the browser is old.
  let POP_OK = false;
  function gbTopLayer(el) {
    try {
      if (!('popover' in el) || typeof el.showPopover !== 'function') return false;
      el.setAttribute('popover', 'manual');
      return true;
    } catch (e) { return false; }
  }
  function gbShow(el) {
    try {
      if (!el || !el.isConnected || !el.hasAttribute('popover')) return;
      if (typeof el.showPopover !== 'function') return;
      if (!el.matches(':popover-open')) el.showPopover();
    } catch (e) { /* not connected / unsupported — the fixed fallback still shows */ }
  }

  /*
   * mountPanel() — where the panel lives. NOT <body>: realm games wipe and
   * replace document.body, which detaches us. document.documentElement
   * survives that. In fullscreen we only re-parent into the fullscreen element
   * when it is a real container (never a <canvas> — its children are fallback
   * content and are not rendered) and only when the top layer is unavailable.
   */
  let gbLastFs = null;
  function mountPanel() {
    if (!panel) return;
    const fs = document.fullscreenElement;
    let parent = document.documentElement || document.body;
    if (fs && !POP_OK && fs.tagName !== 'CANVAS' && fs.tagName !== 'VIDEO' &&
        fs.tagName !== 'IFRAME' && fs.tagName !== 'IMG') {
      parent = fs;
    }
    if (!parent) return;
    if (panel.parentNode !== parent) {
      try { parent.appendChild(panel); } catch (e) { /* ignore */ }
    }
    if (!POP_OK) return;
    // The fullscreen element joins the top layer ABOVE us. Re-opening the
    // popover puts us back on top — but a same-tick hide+show is a no-op, so
    // do it on a later tick. (In fullscreen elementFromPoint is blind to the
    // top layer, so the hit-test below lies there; the click router and the
    // screenshot in tools/panel-lab are the real proof.)
    if (fs !== gbLastFs) {
      gbLastFs = fs;
      try { if (panel.matches(':popover-open')) panel.hidePopover(); } catch (e) { /* ignore */ }
      setTimeout(() => gbShow(panel), 60);
      return;
    }
    gbShow(panel);
  }

  function ensurePanel() {
    const boot = () => {
      if (!document.documentElement && !document.body) { setTimeout(boot, 300); return; }
      if (panel) return;
      panel = document.createElement('div');
      panel.id = 'gota-bots-panel';
      panel.style.cssText = PANEL_CSS;
      POP_OK = gbTopLayer(panel);

      // ---- row 1: status ----
      statusRow = document.createElement('div');
      statusRow.style.cssText = 'display:flex;align-items:center;gap:10px;white-space:nowrap;cursor:default';
      dotEl = mkChip(); dotEl.textContent = '●';
      const engEl = mkChip();
      engEl.id = 'gb-eng';
      botsEl = mkChip();
      specEl = mkChip();
      specEl.style.color = '#9fd0ff';
      exitsEl = mkChip();
      exitsEl.title = 'exit health: warm/cold/degraded/burned — burned exits are never dialed (node server.js exits)';
      lvlEl = mkChip();
      lvlEl.textContent = `L${curLevel()}`;
      lvlEl.title = 'capture-engine level (gotaBotsLvl). Click to cycle L0..L7, page reloads. Raise it if the panel says "no game" while you play — the game\'s WebSocket lives in a nested realm and needs L4+ to be visible.';
      lvlEl.style.cssText = 'cursor:pointer;padding:1px 6px;border-radius:5px;border:1px solid rgba(255,255,255,0.18)';
      const cycleLevel = () => {
        const nl = (curLevel() + 1) % 8;
        try { localStorage.setItem(LVL_KEY, String(nl)); } catch (err) { /* ignore */ }
        toast(`L${nl} — reloading…`);
        setTimeout(() => { try { location.reload(); } catch (err) { /* ignore */ } }, 450);
      };
      lvlEl.addEventListener('click', (e) => {
        e.stopPropagation();
        if (e.__gbRouted) return;
        cycleLevel();
      });
      GB_BTNS.push({ el: lvlEl, press: cycleLevel, release: null, click: cycleLevel });
      statusRow.append(dotEl, engEl, botsEl, specEl, exitsEl, lvlEl);

      // ---- row 2: controls ----
      controlRow = document.createElement('div');
      controlRow.style.cssText = 'display:flex;align-items:center;gap:6px;white-space:nowrap';
      const minus = mkBtn('−', 'one fewer live bot', () => bumpSlider(-1));
      sliderEl = document.createElement('input');
      sliderEl.type = 'range';
      sliderEl.min = '0'; sliderEl.max = '18'; sliderEl.value = '18';
      sliderEl.title = 'how many bots are SPAWNED (live). Bots beyond the limit stay connected as spectators.';
      sliderEl.style.cssText = 'width:150px;vertical-align:middle;accent-color:#50dc78;cursor:pointer';
      sliderEl.addEventListener('input', () => {
        liveLabel.textContent = `${sliderEl.value}/${sliderEl.max}`;
        if (sliderTimer) clearTimeout(sliderTimer);
        sliderTimer = setTimeout(() => {
          sliderTimer = 0;
          deliver({ t: 'maxlive', n: parseInt(sliderEl.value, 10) });
          toast(`slider → ${sliderEl.value} live`);
        }, 250);
      });
      sliderEl.addEventListener('click', (e) => e.stopPropagation());
      const plus = mkBtn('+', 'one more live bot', () => bumpSlider(1));
      liveLabel = mkChip();
      liveLabel.textContent = '18/18';
      liveLabel.style.minWidth = '42px';
      liveLabel.style.textAlign = 'center';

      const splitBtn = mkBtn('SPLIT', 'split every live bot (same as the E key)', () => sendSplit());
      // FEED is a hold: press/release is driven by the click ROUTER, not by the
      // button's own mousedown/mouseleave — a page that calls setPointerCapture
      // on pointerdown fires a bogus mouseleave 10ms later and would release the
      // feed instantly (lab scenario S5).
      const feedBtn = mkBtn('FEED', 'HOLD to feed (same as holding the R key)', null, {
        press: () => sendFeed(true),
        release: () => sendFeed(false),
        click: null, // never a one-shot: FEED is a hold
      });
      feedChip = mkChip();
      feedChip.textContent = '';
      feedChip.style.color = '#ff9d68';

      const spawnBtn = mkBtn('SPAWN', 'spawn every bot: spectating bots late-join, cell-dead bots rejoin on their socket, socket-dead bots reconnect (staggered)', () => {
        toast('SPAWN sent'); deliver({ t: 'spawnall' });
      });
      const despawnBtn = mkBtn('DESPAWN', 'send every live bot back to spectate — sockets stay open, ready to re-spawn', () => {
        toast('DESPAWN sent'); deliver({ t: 'despawnall' });
      });
      const stopBtn = mkBtn('STOP', 'stop the whole farm (bots disconnect with a clean 1000 close)', () => {
        toast('STOP sent'); deliver({ t: 'stop' });
      });
      stopBtn.style.borderColor = 'rgba(255,120,120,0.5)';

      controlRow.append(minus, sliderEl, plus, liveLabel, mkSep(),
        splitBtn, feedBtn, feedChip, mkSep(),
        spawnBtn, despawnBtn, stopBtn);

      panel.append(statusRow, controlRow);
      mountPanel();
    };
    boot();
  }

  /*
   * panelHealth() — the panel has to survive three things a real game does:
   * (1) it wipes/replaces document.body (realm games), (2) it appends an
   * element with the same max z-index later (wins the stacking tie), (3) the
   * player goes fullscreen. v4.1 answers with the top layer + documentElement
   * mounting, so this is now mostly a watchdog: every 400ms make sure we are
   * still mounted and still in the top layer, and name the offender in the
   * console once if something is still visually on top (the click router keeps
   * working either way).
   */
  let _coverReported = 0;
  function panelHealth() {
    if (!panel) return;
    mountPanel();
    // hit-test: is anything ABOVE the panel at its own centre? (Not in
    // fullscreen: elementFromPoint is blind to top-layer elements there, so it
    // reports the canvas no matter what — the click router still works.)
    if (document.fullscreenElement && POP_OK) return;
    try {
      const r = panel.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        const cx = r.left + r.width / 2, cy = r.top + Math.min(r.height / 2, 20);
        const el = document.elementFromPoint(cx, cy);
        if (el && !panel.contains(el)) {
          const el2 = document.elementFromPoint(cx, cy);
          if (el2 && !panel.contains(el2) && Date.now() - _coverReported > 30000) {
            _coverReported = Date.now();
            const d = (x) => x ? `${x.tagName}${x.id ? '#' + x.id : ''}${x.className && typeof x.className === 'string' ? '.' + x.className.split(/\s+/).slice(0, 2).join('.') : ''} z=${getComputedStyle(x).zIndex}` : '?';
            console.log(`[gota-bots] ⚠ panel covered at (${Math.round(cx)},${Math.round(cy)}) by ${d(el2)} — the click router still fires, but if you cannot SEE it, report this line plus __gotaBotsSandbox.audit().`);
          }
        } else if (el && panel.contains(el)) {
          _coverReported = 0;
        }
      }
    } catch (err) { /* ignore */ }
  }

  function mkSep() {
    const s = document.createElement('span');
    s.textContent = '·';
    s.style.opacity = '0.35';
    return s;
  }

  function bumpSlider(d) {
    const v = Math.max(0, Math.min(parseInt(sliderEl.max, 10), parseInt(sliderEl.value, 10) + d));
    sliderEl.value = String(v);
    sliderEl.dispatchEvent(new Event('input'));
  }

  function setHud() {
    ensurePanel();
    if (!panel) return;
    const lvl = curLevel();
    const online = hubOk || httpOk;
    const st = lastStatus || {};
    const engEl = document.getElementById('gb-eng');

    if (!online) {
      dotEl.textContent = '●'; dotEl.style.color = '#ff5f56';
      if (engEl) engEl.textContent = 'hub offline — run "node server.js"';
      botsEl.textContent = ''; specEl.textContent = ''; exitsEl.textContent = '';
      controlRow.style.display = 'none';
      panel.style.opacity = '0.92';
      return;
    }
    panel.style.opacity = '1';
    controlRow.style.display = 'flex';
    dotEl.style.color = '#50dc78';
    const engine = pageEngine ? 'eng ok' : (injectFail ? 'eng BLOCKED (CSP?)' : 'eng…');
    if (engEl) engEl.textContent = engine;
    const alive = st.alive != null ? st.alive : 0;
    const total = st.total != null ? st.total : 0;
    // v4.3.3: "ingame" is the honest count (7c-confirmed + world stream
    // flowing). "alive" alone counted ghosted sessions too — that is the
    // old "shows 3 connected but nothing in-game" lie.
    const ingame = st.ingame != null ? st.ingame : null;
    botsEl.textContent = ingame != null ? `in-game ${ingame} · alive ${alive}/${total}` : `bots ${alive}/${total}`;
    botsEl.style.color = ingame != null ? (ingame > 0 ? '#50dc78' : (alive > 0 ? '#ffb054' : '#e8e8e8')) : (alive > 0 ? '#50dc78' : '#e8e8e8');
    botsEl.title = ingame != null ? `in-game=${ingame}: server-confirmed (7c) AND world frames <3s old. alive=${alive}: state 'spawned' (may include ghosted sessions). connected=${st.connected != null ? st.connected : '?'}` : '';
    specEl.textContent = st.observing ? `spec ${st.observing}` : '';
    const ex = st.exits || null;
    if (ex) {
      exitsEl.textContent = `exits ${ex.warm}w·${ex.cold}c·${ex.degraded}d·${ex.burned}b`;
      exitsEl.style.color = ex.burned ? '#ffb054' : (ex.warm ? '#50dc78' : '#9aa');
    } else {
      exitsEl.textContent = '';
    }
    // slider follows the hub's truth when the user isn't dragging it
    if (sliderEl && !sliderTimer && document.activeElement !== sliderEl) {
      const mx = total || 18;
      if (mx !== lastTotal) {
        lastTotal = mx;
        sliderEl.max = String(mx);
        sliderEl.value = st.maxLive != null ? String(st.maxLive) : String(mx);
      } else if (st.maxLive != null) sliderEl.value = String(st.maxLive);
      else sliderEl.value = String(mx);
      liveLabel.textContent = `${sliderEl.value}/${mx}`;
    }
    feedChip.textContent = feedHeld ? '●' : '';
    lvlEl.textContent = `L${lvl}`;
  }

  let toastUntil = 0;
  function toast(msg) {
    ensurePanel();
    if (!panel) return;
    toastUntil = Date.now() + 700;
    // a floating confirmation under the panel — the panel itself keeps its data
    let t = document.getElementById('gota-bots-toast');
    if (!t) {
      t = document.createElement('div');
      t.id = 'gota-bots-toast';
      t.style.cssText = [
        'position:fixed', 'inset:auto', 'top:64px', 'left:50%', 'right:auto', 'bottom:auto',
        'margin:0', 'transform:translateX(-50%)',
        'z-index:2147483647', 'pointer-events:none',
        'background:rgba(80,220,120,0.18)', 'color:#bfffd9',
        'font:12px/1.4 Consolas,Menlo,monospace', 'padding:4px 12px', 'border-radius:8px',
        'border:1px solid rgba(80,220,120,0.45)', 'white-space:nowrap',
      ].join(';');
      gbTopLayer(t);
      (document.documentElement || document.body).appendChild(t);
    }
    t.textContent = `» ${msg}`;
    gbShow(t);
    setTimeout(() => {
      if (Date.now() >= toastUntil) {
        try { if (t.matches(':popover-open')) t.hidePopover(); else t.style.display = 'none'; } catch (e) { /* ignore */ }
      }
    }, 750);
  }

  // ===================================================================
  // 7) BOOT (top frame only from here)
  // ===================================================================
  connectHub();
  setInterval(() => { setHud(); panelHealth(); if (!hubOk) pollStatus(); }, 400);
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', ensurePanel);
  ensurePanel();

  try {
    window.__gotaBotsSandbox = {
      version: '4.1.0',
      get level() { return curLevel(); },
      setLevel: (n) => { try { localStorage.setItem(LVL_KEY, String(n)); } catch (e) { /* ignore */ } },
      get gameUrl() { return lastGameUrl; },
      get hub() { return { ws: HUB_WS, http: HUB_HTTP, connected: hubOk, fallback: httpOk }; },
      stats: () => ({ pageEngine, injectFail, hubOk, httpOk, lastStatus, lastGameUrl, lastStats, feedHeld }),
      audit: () => {
        const r = panel ? panel.getBoundingClientRect() : null;
        const hit = r && r.width ? (() => { try { return document.elementFromPoint(r.left + r.width / 2, r.top + Math.min(r.height / 2, 20)); } catch (err) { return null; } })() : null;
        const out = {
          version: '4.1.0',
          panel: {
            exists: !!panel, connected: !!(panel && panel.isConnected),
            parent: panel && panel.parentNode ? panel.parentNode.tagName : null,
            topLayer: !!(panel && panel.hasAttribute && panel.hasAttribute('popover')),
            topLayerOpen: !!(panel && panel.matches && panel.matches(':popover-open')),
            rect: r ? { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) } : null,
            receivesClicksAtCenter: !!(hit && panel && panel.contains(hit)),
            topElementAtPanelCenter: hit ? `${hit.tagName}${hit.id ? '#' + hit.id : ''}` : null,
            fullscreenElement: document.fullscreenElement ? document.fullscreenElement.tagName : null,
            buttons: GB_BTNS.length,
          },
          hub: { ws: hubOk, http: httpOk },
          engine: { ok: pageEngine, blocked: injectFail },
          status: lastStatus,
        };
        try { console.log('[gota-bots] audit\n' + JSON.stringify(out, null, 2)); } catch (err) { /* ignore */ }
        return out;
      },
      /*
       * simulateCoveredClick('SPAWN') — the one-command proof. It drops a real
       * click on whatever element is ACTUALLY on top at the SPAWN button's
       * centre and prints what happened. If the console then says
       * "[gota-bots] SPAWN clicked — hub ws" the router works even when the
       * panel is buried; if it says nothing, the page is swallowing events
       * before our document-start listener (only a page that registers on
       * window capture first can do that).
       */
      simulateCoveredClick: (label) => {
        const b = GB_BTNS.filter((x) => x.el.textContent.trim() === String(label))[0];
        if (!b) return { ok: false, why: 'no such button: ' + label, buttons: GB_BTNS.map((x) => x.el.textContent.trim()) };
        const r = b.el.getBoundingClientRect();
        const x = r.left + r.width / 2, y = r.top + r.height / 2;
        const top = document.elementFromPoint(x, y);
        const opts = { bubbles: true, cancelable: true, clientX: x, clientY: y, view: window, composed: true };
        ['pointerdown', 'mousedown', 'pointerup', 'click'].forEach((t) => {
          try { (top || document.body).dispatchEvent(new MouseEvent(t, opts)); } catch (e) { /* ignore */ }
        });
        const res = { ok: true, button: label, at: { x: Math.round(x), y: Math.round(y) }, elementOnTop: top ? `${top.tagName}${top.id ? '#' + top.id : ''}` : null };
        try { console.log('[gota-bots] simulated covered click ' + JSON.stringify(res)); } catch (e) { /* ignore */ }
        return res;
      },
    };
  } catch (e) { /* ignore */ }
})();
