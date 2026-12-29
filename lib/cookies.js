'use strict';
/*
 * lib/cookies.js — v4.3.0 per-exit cookie jar (cf_clearance replay).
 *
 * v4.3.0 adds rawFor()/reArm() — the restart-revive pair. A jar record used
 * to go invisible (forProxy → null) once `exp` passed, so every hub restart
 * re-paid NSL for a clearance that was often still alive. Revive flow:
 * tools/boot-warm.js --verify-only reads the record with rawFor (even a
 * stale one), does ONE page GET through the exit, and auto-warm re-arms the
 * record with reArm() when the origin says 200 — no solve, no replay.
 *
 * The user's mitmproxy golden paste (2026-12-24) settled a long argument:
 * the real browser DOES send `Cookie: cf_clearance=…; __cf_bm=…` on the game
 * wss:// upgrade — devtools never shows it (cookie headers are filtered from
 * the devtools WS view), only a TLS-terminating proxy sees it. cf_clearance
 * is bound to (exit IP + exact User-Agent), so it can only be harvested by a
 * REAL browser that (a) passes the CF challenge and (b) exits through the
 * same IP the bot will dial from — which is exactly what tools/warm.js does.
 *
 * cookies.json: { "<exitKey>": { cookie, ua, exitIp, at, exp } }
 *   exitKey  — keyOf(proxy) from lib/exits.js ('direct' for no proxy)
 *   cookie   — the exact "name=value; name2=value2" string a browser sends
 *   ua       — the warm browser's User-Agent (cf_clearance is UA-bound:
 *              replaying it with a different UA invalidates the pair)
 *   exp      — epoch ms the record goes stale (from the cookie's own expiry;
 *              session cookies get a conservative 30 min)
 *
 * Bot dials through an exit with a fresh record replay the cookie AND the
 * warm browser's UA on the WS upgrade (lib/bot.js); the TLS ClientHello
 * moves to the Chrome major that matches that UA when the pool has it.
 */

const fs = require('fs');
const path = require('path');

const { keyOf } = require('./exits');

const FILE = path.join(process.cwd(), 'cookies.json');
const SESSION_COOKIE_TTL_MS = 30 * 60 * 1000; // cf_clearance for managed challenges is short-lived

function load() {
  try { return JSON.parse(fs.readFileSync(FILE, 'utf8')) || {}; } catch { return {}; }
}

function save(jar) {
  try { fs.writeFileSync(FILE, JSON.stringify(jar, null, 2)); return true; } catch { return false; }
}

/*
 * record() is called by SEVERAL warmers at once (tools/warm-all.js runs one
 * browser per exit in parallel), each doing read→modify→write on cookies.json.
 * Without a lock the last writer wins and the other exits' cookies are lost.
 * Take a lock file, re-read inside it, and write once.
 */
function sleepMs(ms) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* ignore */ }
}

function withJarLock(fn) {
  const lock = FILE + '.lock';
  for (let i = 0; i < 100; i++) { // ~2s max
    let fd = null;
    try {
      fd = fs.openSync(lock, 'wx');
    } catch { sleepMs(20); continue; }
    try {
      return fn();
    } finally {
      try { fs.closeSync(fd); } catch { /* ignore */ }
      try { fs.unlinkSync(lock); } catch { /* ignore */ }
    }
  }
  return fn(); // lock never came free — last-writer-wins beats losing the cookie
}

// age/exp pruning happens on read: stale records vanish on their own
function forProxy(proxy) {
  const rec = rawFor(proxy);
  if (!rec) return null;
  const exp = rec.exp || rec.at + SESSION_COOKIE_TTL_MS;
  if (Date.now() > exp) return null;
  return { ...rec, ageMs: Date.now() - (rec.at || 0), exp };
}

// the record even when `exp` has passed — the restart-revive check needs the
// possibly-still-alive clearance before deciding to pay NSL again
function rawFor(proxy) {
  const jar = load();
  const rec = jar[keyOf(proxy)];
  if (!rec || !rec.cookie || !rec.ua) return null;
  return { ...rec, ageMs: Date.now() - (rec.at || 0) };
}

/*
 * reArm(proxy, expMs) — the clearance was just VERIFIED alive (page 200
 * through the exit, same UA + cookie): trust it for another expMs without
 * re-solving. Keeps the original `at` (the cookie's true age stays visible).
 */
function reArm(proxy, expMs) {
  const k = keyOf(proxy);
  let ok = false;
  withJarLock(() => {
    const jar = load(); // re-read INSIDE the lock
    const rec = jar[k];
    if (!rec || !rec.cookie || !rec.ua) return;
    rec.exp = Date.now() + (expMs || SESSION_COOKIE_TTL_MS);
    jar[k] = rec;
    ok = save(jar);
  });
  return ok;
}

function record(proxy, info) {
  const k = keyOf(proxy);
  let saved = false;
  withJarLock(() => {
    const jar = load(); // re-read INSIDE the lock: parallel warmers must not clobber each other
    jar[k] = {
      cookie: info.cookie,
      ua: info.ua,
      exitIp: info.exitIp || null,
      at: Date.now(),
      exp: info.expMs ? Date.now() + info.expMs : Date.now() + SESSION_COOKIE_TTL_MS,
    };
    saved = save(jar);
  });
  return { saved, key: k };
}

function view() {
  const jar = load();
  const now = Date.now();
  return Object.entries(jar).map(([k, r]) => {
    const exp = r.exp || (r.at || 0) + SESSION_COOKIE_TTL_MS;
    const left = Math.round((exp - now) / 60000);
    return {
      key: k,
      exitIp: r.exitIp || '?',
      cookie: r.cookie || '',
      ua: r.ua || '',
      ageMin: r.at ? Math.round((now - r.at) / 60000) : null,
      minutesLeft: left,
      fresh: left > 0,
    };
  });
}

module.exports = { load, save, forProxy, rawFor, reArm, record, view, FILE };
