#!/usr/bin/env node
'use strict';
/*
 * tools/warm-all.js — warm EVERY exit in parallel (v4.1).
 *
 * What the user asked for: "run ~5 browsers at a time, once it's past the
 * not-a-bot captcha and it loads the main hub and made sure it got all its
 * tokens, continue with the other proxies."
 *
 * One headful Chrome per exit, all at the same time, each with its own
 * pxfwd / DevTools / bridge / profile port so nothing collides. Each child
 * is tools/warm.js in a sandbox of its own:
 *
 *   exit i  →  pxfwd 8118+i  →  Chrome (debug 9222+i, bridge 5100+i)
 *              → play.gota.io → Cloudflare → cf_clearance
 *              → (if the page boots) PLAY → donor identity
 *
 * Results land in ONE cookies.json / donors.json (lib/cookies.js takes a lock
 * around read-modify-write, so parallel writers cannot clobber each other).
 *
 * Usage:
 *   node tools/warm-all.js                 # all exits, 4 at a time
 *   node tools/warm-all.js --at-once 5     # 5 browsers at once
 *   node tools/warm-all.js --only 0,3,5    # specific pool indices
 *   node tools/warm-all.js --stay-ms 20000 # how long to sit after the cookie
 *   node tools/warm-all.js --timeout 300000
 *
 * Exit code 0 if at least one exit came back with a cookie.
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const { parseProxies, loadProxyFile } = require(path.join(ROOT, 'lib', 'manager'));

function flag(name, dflt) {
  const a = process.argv.find((x) => x.startsWith(`--${name}`));
  if (!a) return dflt;
  const eq = a.indexOf('=');
  if (eq > 0) return a.slice(eq + 1);
  const nxt = process.argv[process.argv.indexOf(a) + 1];
  return (nxt && !nxt.startsWith('--')) ? nxt : dflt;
}
function has(name) { return process.argv.includes(`--${name}`); }

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  '/home/z/.cache/ms-playwright/chromium-1200/chrome-linux64/chrome',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
].filter(Boolean);

function findChrome() {
  for (const p of CHROME_CANDIDATES) {
    try { if (fs.existsSync(p)) return p; } catch { /* ignore */ }
  }
  return null;
}

function shortKey(p) {
  const m = /session-([a-z0-9]+)/i.exec(String(p.username || ''));
  const c = /country-([a-z]{2})/i.exec(String(p.username || ''));
  return `${p.host}:${p.port} ${(c ? c[1] : '??')} ${m ? m[1] : 'nosession'}`;
}

(async function main() {
  // loadProxyFile needs a path; it returns { proxies, bad } (or null)
  const proxiesPath = flag('proxies', path.join(ROOT, 'proxies.txt'));
  const file = loadProxyFile(proxiesPath);
  const pool = parseProxies(file && file.proxies);
  if (!pool.length) { console.log(`[warm-all] no proxies in ${proxiesPath}`); process.exit(1); }

  const only = flag('only', '');
  let indices = pool.map((_, i) => i);
  if (only) indices = String(only).split(',').map((s) => parseInt(s.trim(), 10)).filter((n) => !isNaN(n));
  if (has('direct')) indices = [];

  const atOnce = Math.max(1, parseInt(flag('at-once', '1'), 10) || 1); // default 1: five headful Chromes at once grey-screened on the user's desktop
  const stayMs = parseInt(flag('stay-ms', '12000'), 10) || 12000;
  const warmMs = parseInt(flag('warm-ms', '150000'), 10) || 150000; // menu sit = the warming dose
  const perRun = parseInt(flag('timeout', '420000'), 10) || 420000;
  const chrome = findChrome();
  if (!chrome) { console.log('[warm-all] no Chrome found — set CHROME_PATH'); process.exit(1); }

  // v4.1.3: do not open nine browsers against a dead account — one SOCKS5 byte
  // says whether the credentials are even accepted.
  const { probe } = require(path.join(ROOT, 'lib', 'proxy-auth'));
  const acct = await probe(pool[indices[0] || 0], 8000);
  if (!acct.ok) {
    console.log('');
    console.log(`[warm-all] ✖ PROXY ACCOUNT UNUSABLE — ${acct.stage}: ${acct.detail}`);
    console.log('[warm-all]   This is the account (quota / suspension / revoked session), not the exits.');
    console.log('[warm-all]   Nothing can be warmed until the gateway accepts the credentials again.');
    process.exit(1);
  }
  console.log(`[warm-all] proxy account OK (${acct.detail})`);

  console.log(`[warm-all] ${indices.length} exit(s), ${atOnce} browser(s) at a time · ${path.basename(chrome)}`);
  console.log(`[warm-all] each browser: pxfwd → Chrome → play.gota.io → Cloudflare → cf_clearance (+ donor if the page boots)`);

  const results = [];
  let cursor = 0;

  const runOne = (idx) => new Promise((resolve) => {
    const p = pool[idx];
    const i = idx;
    const env = {
      ...process.env,
      GB_FWD_PORT: String(8118 + i),
      GB_DEBUG_PORT: String(9222 + i),
      GB_BRIDGE_PORT: String(5100 + i),
      GB_PROFILE: path.join(ROOT, 'logs', `warm-profile-${i}-${Date.now()}`),
      DISPLAY: process.env.DISPLAY || ':99',
    };
    const args = [path.join(ROOT, 'tools', 'warm.js'), '--proxy', String(i), '--chrome', chrome, '--stay-ms', String(stayMs), '--warm-ms', String(warmMs)];
    const child = spawn(process.execPath, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* ignore */ } }, perRun);
    child.on('exit', () => {
      clearTimeout(timer);
      const cookie = /cf_clearance CAPTURED/.test(out);
      const menu = /MENU reached/.test(out);
      const warm = /exit marked WARM/.test(out);
      const donor = /DONOR CAPTURED/.test(out);
      const err = (out.match(/FATAL:.*/) || [''])[0];
      results.push({ idx: i, key: shortKey(p), cookie, menu, warm, donor, err });
      console.log(`[warm-all] [${i}] ${shortKey(p)}  cookie=${cookie ? 'YES' : 'no '}  menu=${menu ? 'YES' : 'no '}  warm=${warm ? 'YES' : 'no '}${donor ? '  donor=YES' : ''}${err ? ' · ' + err : ''}`);
      resolve();
    });
  });

  const queue = indices.slice();
  const workers = Array.from({ length: Math.min(atOnce, queue.length) }, async () => {
    while (queue.length) {
      const idx = queue.shift();
      if (idx == null) break;
      try { await runOne(idx); } catch (e) { console.log(`[warm-all] [${idx}] crashed: ${e.message}`); }
    }
  });
  await Promise.all(workers);

  const cookies = results.filter((r) => r.cookie).length;
  const donors = results.filter((r) => r.donor).length;
  console.log('\n[warm-all] ── summary ──');
  for (const r of results) console.log(`  [${r.idx}] ${r.key}  cookie=${r.cookie ? 'YES' : 'no'}  donor=${r.donor ? 'YES' : 'no'}`);
  console.log(`[warm-all] ${cookies}/${results.length} exits carry a cf_clearance record · ${donors} donor(s) captured`);
  console.log('[warm-all] `node server.js` now replays Cookie + UA on every dial that has a record (node server.js cookies)');
  process.exit(cookies > 0 ? 0 : 1);
})();
