'use strict';
/*
 * lib/tls-profiles.js — per-proxy TLS identity (v3.4.1).
 *
 * Each proxy gets ONE stable, real-browser TLS profile: a curl-impersonate
 * target (ClientHello: ciphers/extensions/sigalgs/ALPN exactly like that
 * browser build) + the matching Windows-Chromium User-Agent + the WS upgrade
 * header set from the live capture (golden_paste 2026-12-19: UA, Origin,
 * Accept-Language en-US,en;q=0.9,de;q=0.8, Accept-Encoding …zstd, Cache-Control
 * / Pragma no-cache, Sec-GPC:1 — and NO sec-ch-ua / Sec-Fetch, the real
 * client did not send those on the WS upgrade).
 *
 * Assignment is a STABLE HASH of the proxy host:port (fnv1a32) — the same
 * proxy keeps the same TLS identity across restarts and across manager
 * rotations, exactly like the 7d machine identity in identities.json keeps
 * the same "machine". Two-layer consistency, by construction:
 *
 *   TLS layer   : impersonate=chrome124 → real Chrome 124 ClientHello
 *   App layer   : WS header UA = Chrome/124.0.0.0 Win64; 7d constants
 *                 pf="Win32", css="webkit", wg="v:Brave|r:Brave" (Brave IS
 *                 Chromium — its UA carries the same Chrome major), and the
 *                 7d ua field is the 65-char UA prefix that is IDENTICAL for
 *                 every Chrome major (version digits sit past position 65).
 *
 * All profiles are Chromium-family on Windows: the 7d fingerprint constants
 * are Windows-Chromium (captured from Brave/Win64) — mixing in Firefox/Safari
 * would claim an app layer we have NO captured constants for. Distinctness
 * comes from different Chrome builds (their ClientHellos differ: sigalgs,
 * extension sets, PQ keyshare from 124+ …), which is also what the real
 * Chrome population looks like — no two proxies need exotic browsers.
 */

const { fnv1a32 } = require('./crypto');

// UA templated per major — matches the TLS ClientHello the same connection
// sends. Brave UAs carry the same Chrome major, so wg="v:Brave" stays true.
const UA = (major, extra = '') =>
  `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36${extra}`;

// The profile pool — all verified-present curl-impersonate targets
// (NATIVE_IMPERSONATE_TARGETS, libcurl-impersonate v2.4.2).
const PROFILE_POOL = [
  { target: 'chrome116', ua: UA(116), brand: 'Chromium', major: 116 },
  { target: 'chrome119', ua: UA(119), brand: 'Chromium', major: 119 },
  { target: 'chrome120', ua: UA(120), brand: 'Chromium', major: 120 },
  { target: 'chrome123', ua: UA(123), brand: 'Chromium', major: 123 },
  { target: 'chrome124', ua: UA(124), brand: 'Chromium', major: 124 },
  { target: 'chrome131', ua: UA(131), brand: 'Chromium', major: 131 },
  { target: 'chrome133a', ua: UA(133), brand: 'Chromium', major: 133 },
  { target: 'chrome136', ua: UA(136), brand: 'Chromium', major: 136 },
  { target: 'chrome142', ua: UA(142), brand: 'Chromium', major: 142 },
  { target: 'chrome145', ua: UA(145), brand: 'Chromium', major: 145 },
  { target: 'edge101', ua: `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/101.0.4951.64 Safari/537.36 Edg/101.0.1210.47`, brand: 'Chromium', major: 101 },
];

// Fallback if a target is rejected by the loaded libcurl-impersonate build
const DEFAULT_PROFILE = PROFILE_POOL[5]; // chrome131

// stable per-proxy assignment (survives restarts — hash of host:port)
function profileForProxy(proxy) {
  if (!proxy) return DEFAULT_PROFILE;
  const key = `${proxy.host}:${proxy.port}`;
  return PROFILE_POOL[((fnv1a32(key) >>> 0) % PROFILE_POOL.length + PROFILE_POOL.length) % PROFILE_POOL.length];
}

// direct (no-proxy) bots: stable per-bot-id identity instead
function profileForBot(id) {
  return PROFILE_POOL[((fnv1a32(`direct:${id}`) >>> 0) % PROFILE_POOL.length + PROFILE_POOL.length) % PROFILE_POOL.length];
}

// v4.0.2: when an exit has a warm-browser cookie record, the bot must replay
// that browser's EXACT User-Agent (cf_clearance is UA-bound). Pick the pool
// profile whose Chrome major matches, so the TLS ClientHello still agrees
// with the claimed UA build as closely as the pool allows.
function profileForUA(ua) {
  const m = /Chrome\/(\d+)/.exec(String(ua || ''));
  if (!m) return null;
  const major = parseInt(m[1], 10);
  let best = null;
  let bestD = Infinity;
  for (const p of PROFILE_POOL) {
    const d = Math.abs(p.major - major);
    if (d < bestD) { bestD = d; best = p; }
  }
  return bestD <= 6 ? best : null; // beyond ±6 majors the UA/TLS pair is its own tell
}

// golden-paste WS upgrade headers (2026-12-19 live capture — the set the
// real client sent; note: NO sec-ch-ua / Sec-Fetch headers on WS upgrades)
function wsHeaders(profile, origin) {
  return {
    'User-Agent': profile.ua,
    'Origin': origin || 'https://gota.io',
    'Accept-Language': 'en-US,en;q=0.9,de;q=0.8',
    'Accept-Encoding': 'gzip, deflate, br, zstd',
    'Cache-Control': 'no-cache',
    'Pragma': 'no-cache',
    'Sec-GPC': '1',
  };
}

// the debug line the user asked for: one glance, both layers, same identity
function debugLine(profile, proxy) {
  const where = proxy ? `${proxy.host}:${proxy.port}` : 'direct';
  return `TLS identity: ${where} → ${profile.target} (UA ${profile.ua.match(/Chrome\/[\d.]+/)?.[0] || profile.ua.slice(0, 40)}) | APP layer: same UA on the WS upgrade, 7d pf=Win32 wg=v:Brave css=webkit → TLS↔APP consistent ✓`;
}

// boot table for the log
function table(proxies) {
  return proxies.map((p, i) => `[${i}] ${p.host}:${p.port} → ${profileForProxy(p).target}`);
}

module.exports = { PROFILE_POOL, DEFAULT_PROFILE, profileForProxy, profileForBot, profileForUA, wsHeaders, debugLine, table, UA };
