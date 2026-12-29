#!/usr/bin/env node
'use strict';
/*
 * tools/boot-warm.js — v4.1.5: headless boot warm-up (no Chromium).
 *
 * The 2026-12-26 netlog census (mainAllThirdRun.json, a real Chrome boot →
 * game join) settled WHAT a genuine client does before the game WS dials:
 *
 *   1. CF challenge on https://gota.io/camlan/   → cf_clearance cookie
 *   2. page HTML + game JS/assets                (~115 gets)
 *   3. GET https://accounts.gota.io/api/v2/utilities/servers
 *   4. wss://gota-io.firebaseio.com/.ws?v=5&p=1:570450309042:web:380ab6c94d44de2f
 *      (UNAUTHENTICATED — no auth= token, no Firebase Auth, no identitytoolkit
 *       call exists anywhere in the boot; the RTDB socket just reads public
 *       game config. There is NO guest-auth flow and nothing IP-bound is
 *       ever written client-side — the only cookies set are cf_clearance
 *       and __cf_ob.)
 *   5. wss://<game-server>:<port>/  with Cookie: cf_clearance=… on the upgrade
 *
 * Session-21 evidence (real Chromium through exit X → guest bots on exit X
 * survive) says the exit gets its trust mark somewhere in 1–4. This tool
 * replays steps 2–4 through the exit with the NSL-solved cf_clearance + the
 * solver's exact UA + an impersonated chrome ClientHello — no browser, no
 * ad traffic, ~150KB of exit traffic instead of multi-MB Chromium boots.
 *
 * Usage:
 *   node tools/boot-warm.js --proxy 0            # proxies.txt index 0 (jar record)
 *   node tools/boot-warm.js --proxy "socks5://user:pass@host:1080"
 *   optional:
 *     --cookie "cf_clearance=…" --ua "Mozilla/…"   # bypass the jar
 *     --assets N   fetch up to N JS/CSS assets from the page (default 3)
 *     --full       fetch every JS/CSS the page references (fonts/images skipped)
 *     --lean       v4.3.1: fetch ZERO assets (alias for --assets 0) — the
 *                   Dec-26 evidence (n23w6/y7/w9 played full healthy rounds
 *                   after degraded warms that replayed NO page-200 and NO
 *                   assets) says the clearance, not the asset replay, is
 *                   what the join rides on. ~40KB/exit instead of ~150KB.
 *     --no-rtdb    skip the Firebase RTDB socket step
 *     --verify-only  v4.3.0: ONE page GET with the jar's stored clearance
 *                     (a STALE record is fine) — exit 0 = clearance ALIVE
 *                     (page 200), exit 3 = DEAD (403/503 challenge),
 *                     exit 1 = inconclusive (network/parse error). No
 *                     assets/servers/RTDB — this is the free revive probe
 *                     auto-warm runs before re-paying NSL on a restart.
 *
 * Run AFTER the exit has a fresh cookies.json record (nsl-wire.js or a
 * warm.js browser harvest), and BEFORE the bots dial. Exit code 0 = warm.
 */
require('../lib/impers-cache');

const fs = require('fs');
const path = require('path');
const { parseProxy, loadProxyFile } = require('../lib/manager');
const cookies = require('../lib/cookies');
const { profileForUA } = require('../lib/tls-profiles');

const RTDB_WS = 'wss://gota-io.firebaseio.com/.ws?v=5&p=1:570450309042:web:380ab6c94d44de2f';
const PAGE = 'https://gota.io/camlan/';
const SERVERS = 'https://accounts.gota.io/api/v2/utilities/servers';

function argv() { return process.argv.slice(2); }
function flagVal(name) {
  const a = argv().find((x) => x.startsWith(`--${name}`));
  if (!a) return null;
  const eq = a.indexOf('=');
  if (eq > 0) return a.slice(eq + 1);
  const i = argv().indexOf(a);
  const nxt = argv()[i + 1];
  return nxt && !nxt.startsWith('--') ? nxt : true;
}
function has(name) { return argv().some((x) => x === `--${name}` || x.startsWith(`--${name}=`)); }

function socks5h(u) { return u.replace(/^socks5:\/\//i, 'socks5h://'); }

let BYTES = 0;
const T0 = Date.now();
const step = (s) => console.log(`[warm +${((Date.now() - T0) / 1000).toFixed(1)}s] ${s}`);
const fail = (s) => { console.error(`[warm] FAILED — ${s}`); process.exit(1); };

async function main() {
  const impers = await import('impers');
  const { get } = impers;

  // ---- resolve the proxy ----------------------------------------------------
  const arg = flagVal('proxy');
  if (!arg) fail('need --proxy <index-or-url> (see header)');
  let rawLine = null;
  if (arg === 'direct') rawLine = null;
  else if (/^\d+$/.test(String(arg))) {
    const loaded = loadProxyFile(path.join(process.cwd(), 'proxies.txt'));
    const lines = loaded && loaded.proxies ? loaded.proxies : [];
    // re-read RAW lines so the index matches what server.js test --proxy N uses
    const raws = String(fs.readFileSync(path.join(process.cwd(), 'proxies.txt'), 'utf8'))
      .split(/\r?\n/).map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#') && !l.startsWith('//'));
    rawLine = raws[parseInt(arg, 10)] || null;
    if (!rawLine) fail(`proxies.txt has no entry [${arg}] (usable lines: 0..${raws.length - 1})`);
    console.log(`[warm] proxies.txt [${arg}] → ${String(rawLine).replace(/\/\/.*@/, '//<creds>@')}`);
  } else {
    rawLine = String(arg);
    console.log(`[warm] proxy url → ${rawLine.replace(/\/\/.*@/, '//<creds>@')}`);
  }
  const parsed = rawLine ? parseProxy(rawLine) : null;
  const dial = parsed ? socks5h(rawLine) : undefined;

  // ---- identity: jar record or explicit flags --------------------------------
  let cookie = flagVal('cookie');
  let ua = flagVal('ua');
  let recAt = Date.now();
  if (!cookie || !ua) {
    // v4.3.0: --verify-only probes a possibly-STALE record — rawFor() ignores
    // the exp cutoff (forProxy() would return null and hide the clearance we
    // are here to test)
    const rec = parsed
      ? (has('verify-only') ? (cookies.rawFor ? cookies.rawFor(parsed) : cookies.forProxy(parsed)) : cookies.forProxy(parsed))
      : (has('verify-only') ? (cookies.rawFor ? cookies.rawFor(null) : cookies.forProxy(null)) : cookies.forProxy(null));
    if (!rec) fail('no cookies.json record for this exit and no --cookie/--ua. Wire one first: node scripts/nsl-wire.js <botProxyUrl> <exitIp> 240 (NSL solve) — or warm.js browser harvest.');
    cookie = cookie || rec.cookie;
    ua = ua || rec.ua;
    recAt = rec.at || Date.now();
    console.log(`[warm] jar: ${rec.ageMs < 60000 ? '<1' : Math.round(rec.ageMs / 60000)} min old${rec.exitIp ? `, exit ${rec.exitIp}` : ''}`);
  }
  if (!/cf_clearance=/.test(String(cookie))) fail('cookie is not a cf_clearance record');
  const profile = profileForUA(ua);
  if (!profile) fail(`jar UA matches no TLS profile (±6): ${String(ua).slice(0, 60)}`);
  console.log(`[warm] identity: ${profile.target} ClientHello + UA Chrome/${profile.major} family (${String(ua).match(/Chrome\/[\d.]+/)?.[0] || '?'})`);
  console.log(`[warm] cookie: cf_clearance=${String(cookie).replace(/^.*=/, '').slice(0, 32)}…`);

  const H = { 'User-Agent': String(ua), Cookie: String(cookie), 'Accept-Language': 'en-US,en;q=0.9' };
  // curl-impersonate's fingerprint hints say e.g. macOS/chrome145 while the
  // solver UA says Windows/148 — CF can see the inconsistency. Align the
  // client-hint trio to the UA we actually send (the browser's own boot had
  // consistent hints; the netlog proves them on page loads).
  {
    const major = /Chrome\/(\d+)/.exec(String(ua))?.[1];
    const platform = /Windows NT/.test(String(ua)) ? 'Windows' : (/Macintosh/.test(String(ua)) ? 'macOS' : 'Windows');
    if (major) {
      H['Sec-Ch-Ua'] = `"Not?A_Brand";v="99", "Google Chrome";v="${major}", "Chromium";v="${major}"`;
      H['Sec-Ch-Ua-Mobile'] = '?0';
      H['Sec-Ch-Ua-Platform'] = `"${platform}"`;
    }
  }
  const O = { proxy: dial, impersonate: profile.target, timeout: 35, verify: true };

  // ---- v4.3.0 --verify-only: ONE page GET, then a tri-state exit code ------
  if (has('verify-only')) {
    const ageS = Math.round((Date.now() - (recAt || Date.now())) / 1000);
    step(`VERIFY: GET ${PAGE} (cookie age ${ageS}s) — one attempt, no replay of assets/servers/RTDB …`);
    try {
      const v = await get(PAGE, { ...O, headers: { ...H } });
      if (v.status === 200 && /camlan/i.test(v.text || '')) {
        step(`page 200 (${(v.text || '').length}B, camlan=true) — the stored clearance is STILL ALIVE`);
        console.log('[verify] ALIVE — safe to re-arm and skip the NSL re-solve');
        process.exit(0);
      }
      if (v.status === 403 || v.status === 503) {
        step(`page ${v.status} — CF challenge: the clearance is DEAD for this exit/UA`);
        console.log('[verify] DEAD — a fresh NSL solve is needed');
        process.exit(3);
      }
      step(`page ${v.status} — neither 200 nor a challenge code`);
      console.log('[verify] INCONCLUSIVE — treat as dead and re-solve to stay safe');
      process.exit(1);
    } catch (e) {
      step(`page fetch error: ${e.message}`);
      console.log('[verify] INCONCLUSIVE (network error through the exit) — treat as dead');
      process.exit(1);
    }
  }

  // ---- 2. the camlan page (also proves the clearance is live) ---------------
  // Empirics (2026-12-26): a fresh NSL clearance often 403-challenges when
  // first presented from a non-solver client at cookie-age <60s, and CLEARS
  // a couple of minutes later on the same exit/UA/TLS. Retry with gaps
  // instead of giving up; a still-blocked warm continues degraded.
  let page = null;
  let html = '';
  for (let attempt = 1; attempt <= 3; attempt++) {
    step(`GET https://gota.io/camlan/ (attempt ${attempt}, cookie age ${Math.round((Date.now() - (recAt || Date.now())) / 1000)}s) …`);
    try {
      page = await get(PAGE, { ...O, headers: { ...H } });
      html = page.text; BYTES += html.length;
      if (page.status === 200) break;
      step(`page → HTTP ${page.status}${page.status === 403 || page.status === 503 ? ' (challenge — clearance not live for this client yet)' : ''}`);
    } catch (e) { step(`page fetch error: ${e.message}`); }
    page = null;
    if (attempt < 3) await new Promise((r) => setTimeout(r, 20000));
  }
  if (!page || page.status !== 200) {
    console.log('[warm] PAGE NEVER CLEARED — continuing DEGRADED (servers + RTDB still run; the join can still ride the cookie).');
  } else {
    step(`page 200 — ${html.length}B, camlan=${/camlan/i.test(html)}`);
  }
  const degraded = !page || page.status !== 200;
  if (degraded) console.log('[warm] NOTE: without the page+asset load the origin sees no boot — this warm is partial.');

  // ---- 2b. JS/CSS assets the page references --------------------------------
  const refs = [];
  for (const m of html.matchAll(/(?:src|href)=["']([^"']+)["']/g)) refs.push(m[1]);
  const assets = [...new Set(refs)]
    .filter((u) => /\.(js|css)(\?|$)/i.test(u))
    .map((u) => new URL(u, PAGE).href);
  const leanWarm = has('lean'); // v4.3.1 — see the usage header
  const nAssets = has('full') ? assets.length : leanWarm ? 0 : Math.min(parseInt(String(flagVal('assets') || '3'), 10), assets.length);
  step(`page references ${assets.length} JS/CSS — fetching ${nAssets}${leanWarm ? ' (LEAN warm — assets skipped; ~40KB/exit instead of ~150KB)' : ''}`);
  for (const u of assets.slice(0, nAssets)) {
    try {
      const r = await get(u, { ...O, headers: { ...H, Referer: PAGE } });
      const b = r.text; BYTES += b.length;
      step(`asset ${r.status} ${u.replace('https://gota.io', '')} (${b.length}B)`);
    } catch (e) { step(`asset ${u} — error ${e.message}`); }
  }

  // ---- 3. the server list (every real client calls this pre-join) -----------
  step('GET accounts.gota.io/api/v2/utilities/servers …');
  try {
    const srv = await get(SERVERS, { ...O, headers: { ...H, Origin: 'https://gota.io', Referer: 'https://gota.io/' } });
    const txt = srv.text; BYTES += txt.length;
    fs.writeFileSync(path.join(__dirname, '.warm-servers.json'), txt);
    step(`servers ${srv.status} — ${txt.length}B (saved tools/.warm-servers.json)`);
    console.log(`[warm] server list head: ${txt.slice(0, 300).replace(/\s+/g, ' ')}`);
  } catch (e) { step(`servers call failed: ${e.message}`); }

  // ---- 4. the RTDB config socket (unauthenticated, like the browser) --------
  if (!has('no-rtdb')) {
    step('WS gota-io.firebaseio.com/.ws (unauthenticated config read) …');
    try {
      const { WebSocket } = require('ws');
      let agent;
      if (/^socks/i.test(String(dial))) {
        const { SocksProxyAgent } = require('socks-proxy-agent');
        agent = new SocksProxyAgent(dial);
      } else {
        const { HttpsProxyAgent } = require('https-proxy-agent');
        agent = new HttpsProxyAgent(dial);
      }
      await new Promise((resolve) => {
        const ws = new WebSocket(RTDB_WS, { agent, headers: { Origin: 'https://gota.io', 'User-Agent': String(ua) }, handshakeTimeout: 12000 });
        const done = setTimeout(() => { try { ws.terminate(); } catch { } resolve(); }, 2500);
        ws.on('open', () => step('RTDB socket OPEN'));
        ws.on('message', (d) => { step(`RTDB RX ${String(d).slice(0, 120)}`); });
        ws.on('error', (e) => { step(`RTDB error: ${e.message}`); clearTimeout(done); resolve(); });
        ws.on('close', () => { step('RTDB closed'); clearTimeout(done); resolve(); });
        setTimeout(() => { try { ws.close(); } catch { } }, 1600);
      });
    } catch (e) { step(`RTDB step skipped: ${e.message}`); }
  }

  // ---- exit identity at the END of the warm (sticky still holds?) ----------
  try {
    const ipr = await get('https://ipinfo.io/json', { proxy: dial, impersonate: profile.target, timeout: 20 });
    const ip = JSON.parse(ipr.text);
    step(`exit after warm: ${ip.ip} — ${ip.org} (${ip.city}, ${ip.country})`);
    fs.writeFileSync(path.join(__dirname, '.warm-exit.json'), JSON.stringify(ip, null, 2));
  } catch (e) { step(`exit check failed: ${e.message}`); }

  console.log(`[warm] DONE — ~${(BYTES / 1024).toFixed(1)}KB through the exit in ${((Date.now() - T0) / 1000).toFixed(1)}s. Bots may dial now.`);
  try { await impers.closeSharedSession(); } catch { }
  process.exit(0);
}

main().catch((e) => fail(e.message));
