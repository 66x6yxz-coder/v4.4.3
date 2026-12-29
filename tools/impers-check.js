#!/usr/bin/env node
'use strict';
/*
 * tools/impers-check.js — one command that says whether impersonated TLS is
 * usable from this machine (v4.1.4).
 *
 * The 2026-12-25 00:03 run: every bot died in <250ms with
 *   "Browser impersonation not available. Make sure you're using
 *    libcurl-impersonate instead of standard libcurl."
 * after a sandbox restart — the impers loader missed its ~/.cache copy once
 * and silently fell back to the system libcurl. This tool prints, in order:
 *   1. which libcurl file impers resolved (must contain "impersonate")
 *   2. whether curl_easy_impersonate is live in it (a real dial-less probe)
 *   3. whether an impersonate('chrome131') call succeeds on a real handle
 * Exit code 0 = good to farm; 1 = do not start bots, fix this first.
 */
require('../lib/impers-cache'); // same pin the bots get — must be required BEFORE impers

(async () => {
  const fs = require('fs');
  const path = require('path');
  const vendored = path.join(__dirname, '..', '.impers-cache');
  console.log(`vendored bundle : ${fs.existsSync(vendored) ? `present (${vendored})` : 'absent (impers will use/download its default cache)'}`);
  let m;
  try { m = await import('impers'); } catch (e) { console.log(`impers import  : FAILED — ${e.message}`); process.exit(1); }
  let libPath;
  try { libPath = await m.resolveLibcurlPath(); } catch (e) { console.log(`resolve        : FAILED — ${e.message}`); process.exit(1); }
  console.log(`libcurl        : ${libPath}`);
  if (!/impersonate/i.test(libPath)) {
    console.log('               ^ NOT libcurl-impersonate — bots will fail with "Browser impersonation not available".');
    console.log('                 Fix: node -e "require(\'./lib/impers-cache\')" with a populated .impers-cache/, or let impers re-download (delete the dir it printed).');
    process.exit(1);
  }
  try { await m.isUsingImpersonate(); } catch (e) { console.log(`impersonate    : DEAD — ${e.message}`); process.exit(1); }
  console.log('impersonate    : available (curl_easy_impersonate live)');
  // end-to-end: a real handle + chrome131 target, the exact call bots make
  try {
    const c = new m.Curl();
    const rc = c.impersonate('chrome131', false);
    c.cleanup();
    console.log(`chrome131 probe: OK${rc !== undefined && rc !== 0 ? ` (rc=${rc})` : ''}`);
    console.log('\nOK — impersonated TLS is live; bots can dial.');
    process.exit(0);
  } catch (e) {
    console.log(`chrome131 probe: FAILED — ${e.message}`);
    process.exit(1);
  }
})();
