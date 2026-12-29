#!/usr/bin/env node
/*
 * nsl-solve.mjs — NSLSolver Cloudflare-challenge solve for ONE sticky exit.
 *
 * usage:
 *   node nsl-solve.mjs <sid>            e.g.  node nsl-solve.mjs bot1
 *   node nsl-solve.mjs <fullProxyUrl>   e.g.  node nsl-solve.mjs "http://user:pass@rst.geekproxy.net:8989"
 *                                         or   node nsl-solve.mjs "socks5://user:pass@45.38.107.97:6014"
 *   optional:
 *     --out <file>   write the session JSON somewhere other than nsl-session.json
 *                    (auto-warm v4.3.1 uses per-exit files — parallel solves no
 *                    longer clobber each other's session)
 *   node nsl-solve.mjs --balance    print the remaining credit for EVERY
 *                                   configured key (free; /balance is limited
 *                                   to 30 req/min per source IP — we do 1 each)
 *
 * <sid> is the sticky-session WORD — the SAME word that sits between
 * "-session-" and "-time-" in your proxies.txt line. The clearance NSL
 * returns is bound to the exit IP that <sid> currently resolves to, so the
 * bot MUST dial through a line with the same word.
 *
 * The solver API accepts http/https/socks4/socks5 proxy URLs (docs regex:
 * (http|https|socks4|socks5)://(user:pass@)?host:port) — so a socks5-only
 * provider works directly. geekproxy lines still go through the HTTP 8989
 * port by convention (that's the path every successful solve so far used).
 *
 * KEY ROTATION (v4.3.1): NSL bills $0.001 per SUCCESSFUL solve and a fresh
 * signup account only carries ~$0.10 — so the practical workflow is several
 * keys. Key list = NSL_KEY env, config.json "nslKey", config.json "nslKeys"
 * (array), then the bundled default; deduped, tried in order. A key that
 * answers 402 (balance empty) / 401 / 403 is skipped for the REST of this
 * process and the next key retries the same exit. Nothing is billed on
 * failures, and a 429 (CPM bucket empty) costs NOTHING — the request never
 * reached the solver — so we just back off 5/10/20s and retry.
 *
 * Rate limits (nslsolver.com/docs/api-reference/rate-limits, live-read
 * 2026-12-27): PER API KEY, no fixed concurrency cap — you may fire the
 * whole CPM bucket at once (bucket = max_cpm tokens, refills max_cpm/60
 * per second). 429 says "max N captchas per minute" — N is surfaced in
 * the log so you know your key's cap.
 *
 * Writes the session JSON next to this file (or --out). Portable — no
 * absolute paths. Cost: $0.001 per successful solve; failures are not charged.
 */
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// ---- your geekproxy package (edit here if your creds change) --------------
const PROXY_USER_PREFIX = 'gtp1b133687-package-standard-country-de-mode-fast-session-';
const PROXY_PASS = '8a6255b8';
const PROXY_HOST = 'rst.geekproxy.net';
const HTTP_PORT = 8989;                     // geekproxy: HTTP port (the proven solve path)
const TIME_WORD = 'time-120';
// ----------------------------------------------------------------------------
// v4.3.0: key precedence — NSL_KEY env > config.json "nslKey" > the bundled
// default. v4.3.1 adds "nslKeys": [ ... ] (array) — every key in the list is
// tried before giving up, in order env > nslKey > nslKeys[] > bundled default.
const BUNDLED_DEFAULT_KEY = 'nsl_cNW-VlYf4EWm9NhtP5eg5sBVCsPry_of';
const HERE = path.dirname(fileURLToPath(import.meta.url));
let CFG = {};
try { CFG = JSON.parse(fs.readFileSync(path.join(HERE, '..', 'config.json'), 'utf8')) || {}; } catch { /* no config.json — fine */ }

function keyList() {
  const out = [];
  const add = (k) => { k = String(k || '').trim(); if (k && !out.includes(k)) out.push(k); };
  if (process.env.NSL_KEY) add(process.env.NSL_KEY);
  if (typeof CFG.nslKey === 'string' && CFG.nslKey) add(CFG.nslKey);
  if (Array.isArray(CFG.nslKeys)) CFG.nslKeys.forEach((k) => add(k && typeof k === 'object' ? k.key : k));
  add(BUNDLED_DEFAULT_KEY);
  return out;
}
const redactKey = (k) => (String(k).length > 10 ? `${String(k).slice(0, 8)}…${String(k).slice(-4)}` : String(k));

const TARGET_URL = 'https://gota.io/camlan/';
const SITE_KEY = '0x4AAAAAAADnPIDROrmt1Wwj'; // gota.io's real zone turnstile key (from the 2026-12-26 netlog)

// ---- one raw POST /solve with one key (no retries inside) ------------------
function attempt(proxyUrl, key, timeoutMs = 130000) {
  const body = JSON.stringify({ type: 'challenge', url: TARGET_URL, proxy: proxyUrl, site_key: SITE_KEY });
  return new Promise((resolve) => {
    const req = https.request({
      hostname: 'api.nslsolver.com', port: 443, path: '/solve', method: 'POST',
      headers: { 'X-API-Key': key, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      timeout: timeoutMs,
    }, (res) => {
      let b = '';
      res.on('data', (d) => (b += d));
      res.on('end', () => {
        let j = null;
        try { j = JSON.parse(b); } catch { /* non-JSON */ }
        resolve({ status: res.statusCode, json: j, text: b });
      });
    });
    req.on('error', (e) => resolve({ status: 0, json: null, text: String(e && e.message) }));
    req.on('timeout', () => { req.destroy(new Error('NSL api timeout after 130s (docs allow up to 120s)')); });
    req.write(body);
    req.end();
  });
}

function getBalance(key) {
  return new Promise((resolve) => {
    const req = https.request({ hostname: 'api.nslsolver.com', port: 443, path: '/balance', method: 'GET', headers: { 'X-API-Key': key }, timeout: 15000 }, (res) => {
      let b = '';
      res.on('data', (d) => (b += d));
      res.on('end', () => {
        let j = null;
        try { j = JSON.parse(b); } catch { /* non-JSON */ }
        resolve({ status: res.statusCode, json: j, text: b });
      });
    });
    req.on('error', (e) => resolve({ status: 0, json: null, text: String(e && e.message) }));
    req.on('timeout', () => req.destroy(new Error('balance timeout')));
    req.end();
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const args = process.argv.slice(2);
  const outFlag = args.findIndex((a) => a === '--out');
  const outPath = outFlag >= 0 ? path.resolve(args[outFlag + 1] || 'nsl-session.json') : path.join(HERE, 'nsl-session.json');

  // ---- --balance: every configured key, one GET each (free) ----------------
  if (args.includes('--balance')) {
    const keys = keyList();
    console.log(`[balance] ${keys.length} configured key(s) (env > config nslKey > config nslKeys[] > bundled) — asking NSL /balance (free) …`);
    let total = 0; let live = 0;
    for (let i = 0; i < keys.length; i++) {
      const r = await getBalance(keys[i]);
      const bal = typeof r.json?.balance === 'number' ? r.json.balance : parseFloat(String(r.json?.balance ?? 'NaN'));
      const solves = Number.isFinite(bal) ? Math.floor(bal / 0.001) : 0;
      if (r.status === 200 && Number.isFinite(bal)) {
        total += bal; live++;
        console.log(`[balance]   key#${i + 1} ${redactKey(keys[i])}: $${bal.toFixed(4)} ≈ ${solves} solve(s)`);
      } else {
        console.log(`[balance]   key#${i + 1} ${redactKey(keys[i])}: HTTP ${r.status} — ${String(r.json?.error || r.text || '?').slice(0, 120)} (dead/empty — rotation will skip it)`);
      }
    }
    console.log(`[balance] usable balance across live keys: $${total.toFixed(4)} ≈ ${Math.floor(total / 0.001)} solve(s) at $0.001 each`);
    process.exit(live ? 0 : 1);
  }

  const arg = args.find((a) => !a.startsWith('--'));
  if (!arg) {
    console.log('usage: node nsl-solve.mjs <sid>   (e.g. node nsl-solve.mjs bot1)');
    console.log('       node nsl-solve.mjs "<full http proxy url>" [--out <file>]');
    console.log('       node nsl-solve.mjs --balance');
    process.exit(1);
  }
  const isFullUrl = arg.includes('://');
  const sid = isFullUrl ? (arg.match(/-session-([^-]+)(?:-time-\d+)?[:@]/)?.[1] || 'custom') : arg;
  const proxyUrl = isFullUrl ? arg
    : `http://${PROXY_USER_PREFIX}${arg}-${TIME_WORD}:${PROXY_PASS}@${PROXY_HOST}:${HTTP_PORT}`;

  console.log(`[solve] sid=${sid}`);
  console.log(`[solve] proxy=${proxyUrl.replace(/\/\/.*@/, '//<creds>@')}`);
  console.log(`[solve] target=${TARGET_URL} (NSL docs: up to 120s, keep the timeout >= 120s)`);
  console.log(`[solve] out=${outPath}`);

  const keys = keyList();
  console.log(`[solve] ${keys.length} key(s) configured — rotation order: ${keys.map((k, i) => `#${i + 1} ${redactKey(k)}`).join(' → ')}`);

  const t0 = Date.now();
  for (let ki = 0; ki < keys.length; ki++) {
    const key = keys[ki];
    // 429 = CPM bucket empty — costs NOTHING (the request never reached the
    // solver). Back off 5/10/20s and retry the SAME key, max 3 tries.
    for (let try429 = 0; try429 < 3; ) {
      const r = await attempt(proxyUrl, key);
      const secs = Math.round((Date.now() - t0) / 1000);
      if (r.status === 200 && r.json && r.json.success && r.json.cookies && r.json.cookies.cf_clearance) {
        const out = { ...r.json, sid, proxy: proxyUrl.replace(/\/\/.*@/, '//<redacted>@'), solvedAt: new Date().toISOString(), keyIndex: ki + 1 };
        fs.writeFileSync(outPath, JSON.stringify(out, null, 2));
        console.log(`[solve] OK via key#${ki + 1} (${redactKey(key)}) — cost $${r.json.cost} after ${secs}s`);
        console.log(`[solve] UA (replay EXACTLY this): ${r.json.user_agent}`);
        console.log(`[solve] cf_clearance: ${r.json.cookies.cf_clearance.slice(0, 48)}… (${r.json.cookies.cf_clearance.length} chars)`);
        console.log(`[solve] saved → ${outPath}`);
        console.log('[solve] NEXT: keep the SAME sid in proxies.txt, wire it (nsl-wire.mjs --session), warm (tools/boot-warm.js), join.');
        process.exit(0);
      }
      if (r.status === 429) {
        const capm = /max (\d+) captchas per minute/.exec(r.text || '')?.[1];
        const wait = 5000 * Math.pow(2, try429);
        console.log(`[solve] 429 rate limit (free — nothing consumed)${capm ? ` — this key's cap is max ${capm} solves/min` : ''}; backing off ${wait / 1000}s and retrying (try ${try429 + 1}/3)`);
        try429++;
        await sleep(wait);
        continue;
      }
      if (r.status === 402) {
        console.log(`[solve] key#${ki + 1} (${redactKey(key)}) is OUT OF CREDIT (402 — nothing charged)${ki + 1 < keys.length ? ` → rotating to key#${ki + 2}` : ' and no more keys are configured'}`);
        break; // next key
      }
      if (r.status === 401 || r.status === 403) {
        console.log(`[solve] key#${ki + 1} (${redactKey(key)}) rejected (HTTP ${r.status}: ${String(r.json?.error || r.text || '?').slice(0, 120)})${ki + 1 < keys.length ? ' → rotating to the next key' : ''}`);
        break; // next key
      }
      // real solve failure (bad proxy, challenge unsolvable, …) — not charged.
      console.log(`[solve] FAILED: HTTP ${r.status} in ${secs}s — ${String(r.text || '').slice(0, 400)}`);
      console.log('[solve] not charged (NSL bills only successful solves). Fix the error and retry.');
      process.exit(1);
    }
  }
  console.log(`[solve] FAILED — every configured key is empty/invalid. Top up at nslsolver.com or add fresh keys to config.json "nslKeys": ["nsl_…", "nsl_…"], then retry. Nothing was charged.`);
  process.exit(1);
}

main().catch((e) => { console.error(`[solve] error: ${e.message}`); process.exit(1); });
