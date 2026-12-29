#!/usr/bin/env node
'use strict';
/*
 * tools/warm.js — v4.0.0 EXPERIMENTAL: automated browser donor harvester.
 *
 * What the manual flow does (and this automates):
 *   1. a REAL Chrome, its traffic leaving through ONE chosen proxy exit
 *   2. loads gota.io and JOINS a game (you click PLAY, or --auto-join tries)
 *   3. the capture engine (the same realm-ladder engine the userscript uses)
 *      sees the browser's 7A challenge + 7d fingerprint + 7e dice
 *   4. this tool decrypts the 7d with the 7A (lib/crypto), self-checks
 *      s == base36(fnv1a(mx)) and appends the machine identity to donors.json
 *   5. a gentle scripted mouse orbit plays for --stay-ms (real input events —
 *      the page sees a human moving the cursor)
 *   6. Chrome closes, the donor is permanent: every later `node server.js`
 *      boots armed with it (bots = "tabs of this machine")
 *
 * Why REAL Chrome and not headless: the site fronts with Cloudflare and the
 * game itself runs a tamper-check on its realms; --headless=new is a known
 * CF bot-signal. Headful Chrome on your desktop is the honest imitation. On
 * a server use xvfb-run + a real Chrome; the flag stays off by default.
 *
 * Usage:
 *   node tools/warm.js --proxy 0            # entry index (same order as `node server.js proxies`)
 *   node tools/warm.js --direct             # harvest through your home IP
 *   optional:
 *     --chrome "C:\\path\\to\\chrome.exe"   # autodetects Program Files / LocalAppData / Edge
 *     --auto-join                          # best-effort click on the PLAY button
 *     --stay-ms 25000                      # how long to "play" after capture (default 25s)
 *     --keep-open                          # leave Chrome open when done
 *     --fresh-profile                      # new user-data-dir this run — a fresh
 *                                           # profile is a fresh machine identity (mx),
 *                                           # i.e. ONE MORE DONOR for the library
 *     --headless                           # NOT recommended (CF scores headless) — you were warned
 *
 * v4.0.2: warm.js now ALSO captures the exit's cf_clearance (+__cf_bm) cookie
 * and the warm browser's User-Agent into cookies.json — bots dialing this
 * exit replay the exact Cookie + UA pair on the WS upgrade, matching the
 * real client's wire (the mitmproxy golden paste: devtools hides the WS
 * Cookie header, mitmproxy does not). cf_clearance is IP+UA-bound, which is
 * why only a browser through THIS exit can mint a valid one.
 *
 * The proxy: geekproxy-style entries need USER:PASS — Chrome's --proxy-server
 * flag carries no credentials, so warm.js spawns tools/pxfwd.js as a local
 * unauthenticated forwarder (127.0.0.1:8118) exactly like the manual flow.
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const WebSocket = require('ws');

const ROOT = path.join(__dirname, '..');
const cryptoLib = require(path.join(ROOT, 'lib', 'crypto'));
const { parseProxies, loadProxyFile } = require(path.join(ROOT, 'lib', 'manager'));
const cookieJar = require(path.join(ROOT, 'lib', 'cookies'));

// game WS host — the cookie the browser sends THERE is the one bots must
// replay (the golden paste: cf_clearance rides the game wss:// upgrade)
function gameHosts() {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
    const u = String(cfg.gameUrl || 'wss://213-245-254-51-ip.gota.io:1503').replace(/^wss:/i, 'https:');
    return [u];
  } catch { return []; }
}

// Ports are per-instance so several warmers can run at once (tools/warm-all.js
// spawns one per exit). GB_* env vars are set by the parent; solo runs keep the
// historical defaults.
const BRIDGE_PORT = parseInt(process.env.GB_BRIDGE_PORT || '5100', 10);   // page bridge → this tool (ws)
const DEBUG_PORT = parseInt(process.env.GB_DEBUG_PORT || '9222', 10);     // Chrome DevTools
const FWD_PORT = parseInt(process.env.GB_FWD_PORT || '8118', 10);         // local pxfwd (proxy creds live THERE, not in Chrome)

// ---------------------------------------------------------------- cli
function flagVal(name) {
  const argv = process.argv.slice(2);
  const a = argv.find((x) => x.startsWith(`--${name}`));
  if (!a) return null;
  const eq = a.indexOf('=');
  if (eq > 0) return a.slice(eq + 1);
  const nxt = argv[argv.indexOf(a) + 1];
  return nxt && !nxt.startsWith('--') ? nxt : null;
}
const has = (n) => process.argv.some((a) => a === `--${n}` || a.startsWith(`--${n}=`));

// ---------------------------------------------------------------- proxy pick
function pooledProxies() {
  let cfg = {};
  try { cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8')); } catch { /* ok */ }
  const mains = parseProxies(cfg.proxies || []);
  const seen = new Set(mains.map((p) => `${p.host}:${p.port}`));
  const file = cfg.proxiesFile === '' ? '' : (cfg.proxiesFile != null ? String(cfg.proxiesFile) : 'proxies.txt');
  let extras = [];
  if (file) {
    const abs = path.isAbsolute(file) ? file : path.join(process.cwd(), file);
    const loaded = loadProxyFile(abs);
    if (loaded) extras = loaded.proxies.filter((p) => !seen.has(`${p.host}:${p.port}`));
  }
  return [...mains, ...extras];
}

// ---------------------------------------------------------------- chrome pick
function findChrome(override) {
  if (override) {
    if (fs.existsSync(override)) return override;
    console.log(`[warm] --chrome path not found: ${override}`);
    return null;
  }
  const cands = [];
  const pf = process.env.ProgramFiles || 'C:\\Program Files';
  const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const la = process.env.LOCALAPPDATA || '';
  if (process.platform === 'win32') {
    cands.push(
      path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(la, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    );
  } else {
    cands.push('/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
  }
  for (const c of cands) if (fs.existsSync(c)) return c;
  return null;
}

// ---------------------------------------------------------------- capture engine
function extractEngine() {
  // the userscript keeps the page-world engine in one String.raw literal —
  // lift it VERBATIM (same battle-tested ladder, census, 7A/7d/7e capture)
  const src = fs.readFileSync(path.join(ROOT, 'userscript', 'gota-bots.user.js'), 'utf8');
  const m = /const PAGE_PAYLOAD = String\.raw`([\s\S]*?)`;/.exec(src);
  if (!m) throw new Error('PAGE_PAYLOAD not found in userscript/gota-bots.user.js — update the extractor');
  return m[1];
}

const BRIDGE_PAYLOAD = `
(function () {
  'use strict';
  var ws;
  function tryConnect() {
    try { ws = new WebSocket('ws://127.0.0.1:${BRIDGE_PORT}'); } catch (e) { setTimeout(tryConnect, 2000); return; }
    ws.onopen = function () { try { ws.send(JSON.stringify({ t: '__warm-hello', url: location.href })); } catch (e) {} };
    ws.onclose = function () { setTimeout(tryConnect, 2000); };
    ws.onerror = function () {};
  }
  tryConnect();
  window.addEventListener('message', function (ev) {
    var d = ev.data;
    if (d && d.__gotaBots === 1 && d.m) {
      try { if (ws && ws.readyState === 1) ws.send(JSON.stringify(d.m)); } catch (e) {}
    }
  });
})();
`;

// ---------------------------------------------------------------- donor decode (mirrors server.js)
function decodeDonor(rx7aHex, tx7dHex, tx7eHex) {
  const f7e = Buffer.from(tx7eHex, 'hex').slice(2).toString('latin1');
  const g = (k) => (new RegExp(`\\|${k}:([0-9A-Za-z]+)`).exec(f7e) || [])[1] || null;
  const f = { h: g('h'), p: g('p'), q: g('q'), r: g('r'), s: g('s') };
  if (!f.h || !f.s) throw new Error('7e missing h/s fields');
  const blob = JSON.parse(cryptoLib.decrypt7d(Buffer.from(tx7dHex, 'hex').slice(3), Buffer.from(rx7aHex, 'hex')));
  if (!blob.mx) throw new Error('decoded 7d has no mx');
  if (cryptoLib.base36Encode(cryptoLib.fnv1a32(blob.mx)) !== f.s) {
    throw new Error(`self-check failed (7e s=${f.s} != fnv1a(mx) of the decoded blob)`);
  }
  return { blob, sevenE: f7e, at: Date.now() };
}

function appendDonor(donor) {
  const file = path.join(ROOT, 'donors.json');
  let list = [];
  try { list = JSON.parse(fs.readFileSync(file, 'utf8')) || []; } catch { /* first */ }
  if (!list.some((d) => d && d.blob && d.blob.mx === donor.blob.mx)) {
    list.push(donor);
    if (list.length > 8) list.shift();
    fs.writeFileSync(file, JSON.stringify(list, null, 2));
    return { file, added: true, total: list.length };
  }
  return { file, added: false, total: list.length };
}

// ---------------------------------------------------------------- minimal CDP client
class Cdp {
  constructor(wsUrl) { this.wsUrl = wsUrl; this.id = 0; this.pending = new Map(); this.ws = null; }
  connect() {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(this.wsUrl, { maxPayload: 64 * 1024 * 1024 });
      this.ws.on('message', (m) => {
        try {
          const d = JSON.parse(m.toString());
          if (d.id && this.pending.has(d.id)) {
            const { res, rej } = this.pending.get(d.id);
            this.pending.delete(d.id);
            d.error ? rej(new Error(d.error.message || 'cdp error')) : res(d.result);
          }
        } catch (e) { /* ignore */ }
      });
      this.ws.on('open', () => resolve());
      this.ws.on('error', (e) => reject(e));
    });
  }
  send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++this.id;
      this.pending.set(id, { res: resolve, rej: reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  close() { try { this.ws.close(); } catch { /* ignore */ } }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function findPageTarget() {
  for (let i = 0; i < 40; i++) {
    try {
      const res = await new Promise((resolve, reject) => {
        http.get(`http://127.0.0.1:${DEBUG_PORT}/json/list`, (r) => {
          let b = '';
          r.on('data', (c) => { b += c; });
          r.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { reject(e); } });
        }).on('error', reject);
      });
      const page = (Array.isArray(res) ? res : []).find((t) => t.type === 'page');
      if (page) return page.webSocketDebuggerUrl;
    } catch { /* chrome not up yet */ }
    await sleep(500);
  }
  throw new Error('Chrome DevTools never answered on :' + DEBUG_PORT);
}

// ---------------------------------------------------------------- main
async function main() {
  console.log('[warm] EXPERIMENTAL donor harvester — headful REAL Chrome is the supported mode (headless is a CF signal)');
  const proxies = pooledProxies();
  const idx = flagVal('proxy');
  let proxy = null;
  if (has('direct')) {
    console.log('[warm] --direct: harvesting through YOUR OWN IP');
  } else if (idx == null) {
    console.log('[warm] no --proxy N and no --direct. Pool:');
    proxies.forEach((p, i) => console.log(`  [${i}] ${p.host}:${p.port} (${p.protocol})`));
    console.log('pick one:  node tools/warm.js --proxy 0   (or --direct)');
    return;
  } else {
    proxy = proxies[parseInt(idx, 10)];
    if (!proxy) { console.log(`[warm] --proxy ${idx}: no such entry (pool has ${proxies.length})`); return; }
    console.log(`[warm] exit chosen: [${idx}] ${proxy.host}:${proxy.port} (${proxy.protocol})`);
  }

  const chrome = findChrome(flagVal('chrome'));
  if (!chrome) { console.log('[warm] no Chrome/Edge found — pass --chrome "C:\\path\\to\\chrome.exe"'); return; }
  console.log(`[warm] browser: ${chrome}`);

  // local forwarder for authenticated proxies (Chrome can't carry proxy creds)
  let fwd = null;
  const chromeArgs = [
    `--remote-debugging-port=${DEBUG_PORT}`,
    `--user-data-dir=${process.env.GB_PROFILE || path.join(ROOT, 'logs', has('fresh-profile') ? `warm-profile-${Date.now()}` : 'warm-profile')}`,
    '--no-first-run', '--no-default-browser-check', '--new-window',
    '--window-size=1100,780',
    // Linux/container: Chrome refuses to start without this when the sandbox
    // is unavailable (DevTools then never answers and the tool reports FATAL).
    '--no-sandbox', '--disable-dev-shm-usage',
    // software WebGL: gota's client boots a canvas; a container GPU is
    // blocklisted and the menu never appears without this
    '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist',
    // Turnstile's passive checks read navigator.webdriver; CDP-driven Chrome
    // sets it. Clearing it is the single cheapest "not a bot" signal.
    '--disable-blink-features=AutomationControlled',
    // the Playwright chromium build ships its own extension; CF scores the
    // extension surface too, and it does nothing for us here
    '--disable-extensions',
  ];
  if (proxy) {
    fwd = spawn(process.execPath, [path.join(ROOT, 'tools', 'pxfwd.js'), String(FWD_PORT), proxy.protocol === 'socks5' ? 'socks5' : 'http', String(proxy.username || ''), String(proxy.password || ''), proxy.host, String(proxy.port)], { stdio: 'inherit' });
    await sleep(700);
    // pxfwd LISTENS as a plain HTTP-CONNECT proxy (it dials the socks5/http
    // upstream itself) — so Chrome must always point at it with http://,
    // never socks5:// (v4.0.2 fix: the socks5:// listener URL made every
    // navigation die silently on about:blank)
    chromeArgs.push(`--proxy-server=http://127.0.0.1:${FWD_PORT}`);
    console.log(`[warm] traffic: Chrome → http://127.0.0.1:${FWD_PORT} (pxfwd CONNECT) → ${proxy.protocol} ${proxy.host}:${proxy.port}`);
  }
  if (has('headless')) { chromeArgs.push('--headless=new'); console.log('[warm] ⚠ --headless: Cloudflare scores headless builds — expect a challenge loop. You were warned.'); }
  // v4.0.2: --chrome-flag "--use-gl=swiftshader" (repeatable) — passthrough for
  // Xvfb/virtual-display setups where autodetected GPU flags misbehave
  for (const a of process.argv) {
    if (a.startsWith('--chrome-flag=')) chromeArgs.push(a.slice('--chrome-flag='.length));
  }

  const chromeProc = spawn(chrome, [...chromeArgs, 'https://play.gota.io/'], { stdio: ['ignore', 'ignore', 'pipe'] });
  // Chrome's stderr is the only place a refused launch explains itself
  // (missing --no-sandbox, profile lock, bad flags). Keep it in the log.
  chromeProc.stderr.on('data', (d) => {
    const s = String(d);
    if (/ERROR|FATAL|refused|cannot|failed to/i.test(s) && !/dbus|UPower|gcm|DEPRECATED_ENDPOINT|GpuControl/.test(s)) {
      console.log('[warm][chrome] ' + s.trim().slice(0, 200));
    }
  });
  const bye = () => {
    try { chromeProc.kill(); } catch { /* ignore */ }
    try { if (fwd) fwd.kill(); } catch { /* ignore */ }
  };
  process.on('SIGINT', () => { bye(); process.exit(0); });
  process.on('SIGTERM', () => { bye(); process.exit(0); });

  // ---- bridge server: the page's engine talks to us here ----
  const engine = extractEngine();
  let last7a = null; let last7d = null;
  let captured = null;
  const bridge = new WebSocket.Server({ port: BRIDGE_PORT, host: '127.0.0.1' }, () => {
    console.log(`[warm] bridge listening on ws://127.0.0.1:${BRIDGE_PORT} — waiting for the page engine…`);
  });
  bridge.on('connection', (ws) => {
    ws.on('message', (m) => {
      let msg = null;
      try { msg = JSON.parse(m.toString()); } catch { return; }
      if (msg.t === '__warm-hello') { console.log(`[warm] page bridge connected (${msg.url})`); return; }
      if (msg.t === 'rx7a' && msg.hx) { last7a = msg.hx; return; }
      if (msg.t === 'tx' && msg.op === 0x7d && msg.hx) { last7d = msg.hx; return; }
      if (msg.t === 'tx' && msg.op === 0x7e && msg.hx && last7a && last7d) {
        try {
          captured = decodeDonor(last7a, last7d, msg.hx);
          const r = appendDonor(captured);
          console.log(`[warm] ★ DONOR CAPTURED — mx=${captured.blob.mx} ${r.added ? `SAVED (${r.total} in ${path.basename(r.file)})` : `(already in the library, ${r.total} total)`}`);
          console.log('[warm] every future `node server.js` (with cloneFP/--clone) boots armed with this identity');
        } catch (e) {
          console.log(`[warm] decode failed: ${e.message} (a new join re-arms fresh frames)`);
        }
        last7a = null; last7d = null;
      }
    });
  });

  // ---- CDP: inject engine + bridge on every new document, then play ----
  const cdp = new Cdp(await findPageTarget());
  await cdp.connect();
  console.log('[warm] CDP attached');
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  try { await cdp.send('Network.enable'); } catch { /* cookies still readable without events */ }
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: engine });
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: BRIDGE_PAYLOAD });
  // the page may already be past document-start — inject into the CURRENT doc too
  await cdp.send('Runtime.evaluate', { expression: engine, includeCommandLineAPI: false });
  // v4.1: the first target is often about:blank (Chrome opens the tab, then
  // navigates). If we are not on the game, navigate THIS target so the engine
  // and the bridge run in the document that actually loads the game.
  try {
    const here = await cdp.send('Runtime.evaluate', { expression: 'location.href', returnByValue: true });
    const href = String((here && here.result && here.result.value) || '');
    if (!/gota\.io/i.test(href)) {
      console.log(`[warm] target is ${href || 'about:blank'} — navigating to play.gota.io`);
      await cdp.send('Page.navigate', { url: 'https://play.gota.io/' });
      await sleep(2500);
    }
    // v4.1: the capture engine needs L4+ to see the game's nested-realm
    // WebSocket (7A/7D/7E). Default L0 captures NOTHING — that is why earlier
    // runs printed "no donor captured" while the cookie still minted fine.
    try {
      await cdp.send('Runtime.evaluate', { expression: "try{localStorage.setItem('gotaBotsLvl','4')}catch(e){}" });
      await cdp.send('Page.reload');
      await sleep(2500);
    } catch (e) { /* ignore */ }
  } catch (e) { /* ignore */ }
  await cdp.send('Runtime.evaluate', { expression: BRIDGE_PAYLOAD, includeCommandLineAPI: false });
  console.log('[warm] capture engine injected — JOIN A GAME in the Chrome window (click PLAY)');

  // ---- v4.0.2: cookie + UA + exit-IP harvest (the cf_clearance replay) ----
  let cookieSaved = false;
  async function harvestCookies() {
    if (cookieSaved) return;
    try {
      const urls = ['https://gota.io/', 'https://play.gota.io/', ...gameHosts()];
      const res = await cdp.send('Network.getCookies', { urls });
      const cookies = (res && res.cookies) || [];
      const wanted = cookies.filter((c) => c.name === 'cf_clearance' || c.name === '__cf_bm');
      if (!wanted.some((c) => c.name === 'cf_clearance')) return; // CF not passed yet
      // exactly the string a browser puts on the wire for these hosts
      const cookieStr = wanted.map((c) => `${c.name}=${c.value}`).join('; ');
      const uaRes = await cdp.send('Runtime.evaluate', { expression: 'navigator.userAgent', returnByValue: true });
      const ua = (uaRes && uaRes.result && uaRes.result.value) || '';
      // exit IP from the PAGE's perspective (goes through the proxy)
      let exitIp = null;
      try {
        const ipRes = await cdp.send('Runtime.evaluate', {
          expression: 'fetch("https://api.ipify.org?format=text").then(r=>r.text()).catch(()=>"")',
          returnByValue: true,
          awaitPromise: true,
        });
        exitIp = ((ipRes && ipRes.result && ipRes.result.value) || '').trim() || null;
      } catch { /* ipify blocked — exitIp stays null, not fatal */ }
      // expiry: the cookie's own expires (epoch s); -1/session → 30 min
      const cl = wanted.find((c) => c.name === 'cf_clearance');
      const expMs = cl && cl.expires > 0 ? Math.max(0, cl.expires * 1000 - Date.now()) : 30 * 60 * 1000;
      const r = cookieJar.record(proxy, { cookie: cookieStr, ua, exitIp, expMs });
      cookieSaved = true;
      console.log(`[warm] ★ cf_clearance CAPTURED${exitIp ? ` (exit ${exitIp})` : ''} — valid ~${Math.round(expMs / 60000)} min; bots dialing this exit replay Cookie + this browser's UA on the WS upgrade`);
      if (!r.saved) console.log('[warm] ⚠ cookies.json not writable — the capture is lost on exit');
    } catch (e) { /* transient (page navigating) — retried by the loop */ }
  }

  const autoJoin = async () => {
    // best-effort: the menu is canvas/DOM-mixed; we try common selectors and
    // a center-screen click. If it misses, click PLAY yourself — the capture
    // works either way.
    await sleep(9000);
    try {
      await cdp.send('Runtime.evaluate', { expression: `(function(){
        var sels = ['#playButton','.play-button','button.play','[class*="play" i]','[id*="play" i]'];
        for (var i = 0; i < sels.length; i++) {
          var els = document.querySelectorAll(sels[i]);
          for (var j = 0; j < els.length; j++) {
            var el = els[j];
            var r = el.getBoundingClientRect();
            if (r.width > 10 && r.height > 8) { el.click(); return 'clicked ' + sels[i]; }
          }
        }
        return 'no selector matched';
      })()` });
      await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: 550, y: 500, button: 'left', clickCount: 1 });
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 550, y: 500, button: 'left', clickCount: 1 });
      console.log('[warm] --auto-join: clicked best-effort (if you are not in a game, click PLAY yourself)');
    } catch (e) { console.log(`[warm] auto-join failed: ${e.message} — click PLAY yourself`); }
  };
  if (has('auto-join')) autoJoin();

  // gentle human-looking cursor orbit — real CDP input events; the page and
  // the game's own 0x10 relay see an actual mouse moving
  const stayMs = has('stay-ms') ? parseInt(flagVal('stay-ms'), 10) || 25000 : 25000;
  // v4.1.2: how long to sit at the MENU after the client boots. That sit is the
  // warming dose (session 21: boot + guest-auth, no join needed).
  const warmMs = has('warm-ms') ? parseInt(flagVal('warm-ms'), 10) || 150000 : 150000;
  const t0 = Date.now();
  let moved = 0;
  let lastCookiePoll = 0;
  let lastCfClick = 0;
  let lastJoinTry = 0;
  let navigatedAfterCookie = false;
  let menuAt = 0;
  let lastMenuProbe = 0;
  let warmed = false;

  /*
   * cfClick() — pass the Cloudflare Turnstile interstitial unattended.
   * Headful Chrome is NOT detected (headless is), but the managed challenge
   * still wants a checkbox press. The checkbox lives inside a cross-origin
   * iframe, so we locate the IFRAME element (same-origin to us) and dispatch a
   * real CDP mouse click at its centre — the widget's checkbox is centred, so
   * the click lands on it. If no iframe is found yet we blind-click the middle
   * of the viewport (where the challenge panel renders) as a fallback.
   */
  const cfClick = async () => {
    try {
      const r = await cdp.send('Runtime.evaluate', {
        expression: `(() => {
          // Turnstile renders inside an OPEN SHADOW ROOT — document.querySelectorAll
          // never sees it. Walk every element's shadowRoot too.
          const deep = (sel, root) => {
            const out = [...(root.querySelectorAll ? root.querySelectorAll(sel) : [])];
            const all = root.querySelectorAll ? root.querySelectorAll('*') : [];
            for (const el of all) { if (el.shadowRoot) out.push(...deep(sel, el.shadowRoot)); }
            return out;
          };
          const out = [];
          for (const f of deep('iframe', document)) {
            const tag = ((f.src || '') + ' ' + (f.title || '')).toLowerCase();
            const b = f.getBoundingClientRect();
            if (b.width < 20 || b.height < 20) continue;
            if (tag.indexOf('cloudflare') >= 0 || tag.indexOf('turnstile') >= 0 ||
                tag.indexOf('challenge') >= 0 || b.width < 420) {
              out.push({ x: b.left + b.width / 2, y: b.top + b.height / 2, w: b.width, h: b.height, src: tag.slice(0, 40) });
            }
          }
          return out;
        })()`,
        returnByValue: true,
      });
      const pts = (r && r.result && r.result.value) || [];
      if (pts.length) {
        const pt = pts[0];
        await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: Math.round(pt.x), y: Math.round(pt.y), button: 'none' });
        await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: Math.round(pt.x), y: Math.round(pt.y), button: 'left', clickCount: 1 });
        await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: Math.round(pt.x), y: Math.round(pt.y), button: 'left', clickCount: 1 });
        return `clicked ${pt.w | 0}x${pt.h | 0} widget (${pt.src})`;
      }
      // no widget in the DOM yet: the checkbox sits ~30px in from the LEFT edge
      // of a ~300px-wide centred panel, so sweep a row of points at mid-height
      for (const dx of [-140, -100, -60, -20, 20, 60]) {
        const x = 550 + dx;
        await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y: 390, button: 'none' });
        await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y: 390, button: 'left', clickCount: 1 });
        await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y: 390, button: 'left', clickCount: 1 });
        await sleep(120);
      }
      return 'row sweep (no widget found)';
    } catch (e) { return 'click failed: ' + e.message; }
  };

  while (Date.now() - t0 < stayMs + warmMs + 180000) { // cookie + boot + warm dose + slack
    if (warmed) break;
    if (captured && Date.now() - captured.at > stayMs) break;
    if (!cookieSaved && Date.now() - lastCookiePoll > 3000) { // v4.0.2: poll until CF passes
      lastCookiePoll = Date.now();
      await harvestCookies();
    }
    if (!cookieSaved && Date.now() - lastCfClick > 4000) { // v4.1: unattended Turnstile
      lastCfClick = Date.now();
      const what = await cfClick();
      if (Date.now() - t0 < 30000) console.log(`[warm] cf: ${what}`);
    }
    /*
     * v4.1.2 — WARM, DON'T JOIN (session 21). The exit is warmed by the client
     * BOOTING to the menu, not by playing: the boot triggers
     * accounts.gota.io + firebase guest-auth, which is what the server scores.
     * A cookie alone does NOT warm (M1: CF pass + 75s on menu → bot still
     * ghosted). So: once a cookie exists, load the real page, wait for the
     * menu (no "Loading…", canvas up), sit --warm-ms, then mark the exit WARM
     * in exits.json so the farm prefers it and does not burn it for a cold ghost.
     */
    if (cookieSaved && !navigatedAfterCookie) {
      navigatedAfterCookie = true;
      try {
        console.log('[warm] cookie in hand — loading the client to the menu (the BOOT is what warms the exit)');
        await cdp.send('Page.navigate', { url: 'https://play.gota.io/' });
      } catch (e) { /* ignore */ }
    }
    if (cookieSaved && !menuAt && Date.now() - lastMenuProbe > 3000) {
      lastMenuProbe = Date.now();
      try {
        const r = await cdp.send('Runtime.evaluate', {
          expression: `(() => {
            const txt = (document.body && document.body.innerText) || '';
            const challenge = /Just a moment|Verify you are human|Performing security verification/i.test(txt) || document.title === 'Just a moment...';
            const loading = /Loading interface|Loading\\s*\\.\\.\\./i.test(txt);
            const c = document.querySelector('canvas');
            const b = c ? c.getBoundingClientRect() : null;
            return { challenge, loading, canvas: !!(b && b.width > 200 && b.height > 200), title: document.title };
          })()`,
          returnByValue: true,
        });
        const v = (r && r.result && r.result.value) || {};
        if (!v.challenge && !v.loading && v.canvas) {
          menuAt = Date.now();
          console.log(`[warm] ★ MENU reached (client booted, guest-auth running) — sitting ${Math.round(warmMs / 1000)}s …`);
        }
      } catch (e) { /* navigating */ }
    }
    if (menuAt && !warmed && Date.now() - menuAt >= warmMs) {
      warmed = true;
      try {
        const { ExitRegistry, keyOf } = require(path.join(ROOT, 'lib', 'exits'));
        const reg = new ExitRegistry({}, () => {});
        reg.ensure([proxy]);
        reg.record(keyOf(proxy), 'pass', `browser warm: client booted to menu + ${Math.round(warmMs / 1000)}s sit`);
        console.log('[warm] ★ exit marked WARM in exits.json — the farm prefers it and will not burn it for a cold ghost');
      } catch (e) { console.log(`[warm] ⚠ could not mark the exit warm: ${e.message}`); }
      break;
    }
    if (captured) {
      const t = Date.now() / 1000;
      const x = Math.round(550 + Math.cos(t * 0.7) * 260);
      const y = Math.round(400 + Math.sin(t * 0.9) * 180);
      try {
        await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none' });
        moved++;
      } catch { /* page navigating */ }
    }
    await sleep(120);
  }

  if (warmed) {
    console.log(`[warm] ★ DONE — exit warmed (client booted to menu + ${Math.round(warmMs / 1000)}s sit) and marked WARM in exits.json.`);
    console.log('[warm] now run: node server.js  — the farm prefers this exit and will not burn it for a cold ghost.');
  } else if (cookieSaved && menuAt) {
    console.log(`[warm] cookie captured and menu reached, but the ${Math.round(warmMs / 1000)}s warm sit did not finish — rerun with a longer --warm-ms.`);
  } else if (cookieSaved) {
    console.log('[warm] cookie captured, but the client never reached the menu (CF interstitial or a stuck "Loading…" screen).');
    console.log('[warm] A cookie alone does NOT warm the exit — the client must boot (accounts.gota.io + firebase guest-auth). Try another exit, or run this on a desktop Chrome that clears the interstitial.');
  } else {
    console.log('[warm] no cf_clearance captured (CF not passed, or the challenge looped) — this exit cannot be warmed here.');
  }
  if (captured) console.log('[warm] (a donor identity was also captured — not needed for warm exits, kept for --clone)');
  if (!has('keep-open')) {
    console.log('[warm] closing Chrome…');
    bye();
    setTimeout(() => process.exit(0), 400);
  } else {
    console.log('[warm] --keep-open: Chrome stays up — Ctrl+C here when you are done');
  }
}

main().catch((e) => { console.error(`[warm] FATAL: ${e.message}`); process.exit(1); });
