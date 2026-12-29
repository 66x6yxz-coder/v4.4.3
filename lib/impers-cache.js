'use strict';
/*
 * lib/impers-cache.js — recycle-proof libcurl-impersonate location pin (v4.1.4).
 *
 * The `impers` npm package stores its downloaded libcurl-impersonate in
 * ~/.cache/impers/... — OUTSIDE the project tree. On this sandbox the home
 * cache does not reliably survive restarts: the 2026-12-25 00:03 run booted
 * into a cold loader, silently fell back to the system libcurl, and every bot
 * died in 236ms with "Browser impersonation not available" (curl_easy_impersonate
 * symbol null — standard libcurl, not libcurl-impersonate). The .so was STILL
 * THERE minutes later; the loader just missed it once. Empirically fragile.
 *
 * Fix: vendor the bundle at <repo>/.impers-cache/v2.4.2/linux-x64/ (survives
 * recycles, lives with the code) and pin IMPER_CACHE_DIR to it BEFORE the
 * first `import('impers')`. impers' loader (dist/ffi/loader.js getCacheRoot)
 * honors IMPER_CACHE_DIR verbatim, and findCachedLibrary() short-circuits the
 * download entirely — no GitHub fetch, no lock games, no fallback window.
 *
 * On the user's Windows box the vendored dir does not exist (gitignored,
 * excluded from the zip), so this is a no-op and impers uses its normal
 * %LOCALAPPDATA% path. Idempotent: safe to require from every entry point.
 */
const path = require('path');
const fs = require('fs');

function pinImpersCache() {
  if (process.env.IMPER_CACHE_DIR) return process.env.IMPER_CACHE_DIR; // explicit override wins
  const vendored = path.join(__dirname, '..', '.impers-cache');
  try {
    if (fs.existsSync(vendored)) {
      process.env.IMPER_CACHE_DIR = vendored;
      return vendored;
    }
  } catch { /* unreadable → let impers use its default */ }
  return null;
}

pinImpersCache();

module.exports = { pinImpersCache, vendoredDir: path.join(__dirname, '..', '.impers-cache') };
