#!/usr/bin/env node
'use strict';
/*
 * tools/proxy-matrix.js — v3.4.8 (2026-12-24): the proxy-path differential,
 * automated. Runs the SAME bot through a list of configurations — direct
 * control, each proxy exit, TLS target, e5 style, d9, mouse, spectate — and
 * prints a verdict table so the kill variable is isolated without guessing.
 *
 * WHY: the 2026-12-24 direct run PASSED (leaderboard + 0x46) with the same
 * bytes that stall through every proxy. The protocol is proven; the variable
 * is the path. This script runs the A/B matrix on YOUR machine (the sandbox
 * cannot run libcurl-impersonate, so it must run where the transport works).
 *
 * USAGE
 *   node tools/proxy-matrix.js                 # full matrix (~11 tests, ~5 min)
 *   node tools/proxy-matrix.js --quick         # 4 core tests (~90s)
 *   node tools/proxy-matrix.js --only 0,1,2    # specific test indexes
 *   node tools/proxy-matrix.js --seconds 30    # per-test wall clock (default 25)
 *   node tools/proxy-matrix.js --url wss://... # override the game server
 *
 * WHAT IT DOES
 *   1. backs up config.json → config.json.matrix-bak (restored in finally)
 *   2. for each test: writes config.json with the test's overrides, spawns
 *      `node server.js test …`, captures stdout+stderr for N seconds, kills it
 *   3. parses the log: ◀7c, world-stream start, RX-world frame count, bot name
 *      on the leaderboard, the watchdog "world stream stalled", death/1008
 *   4. prints one row per test + saves every raw log under logs/matrix-<ts>/
 *
 * VERDICTS
 *   PASS    7c + world frames keep flowing for the whole test + bot on board
 *   STALL   7c + world started, then the 6.5s watchdog / death  ← the proxy kill
 *   NO-7C   never reached the server confirm (auth/path failed)
 *   PARTIAL world flows but the bot never reached the leaderboard
 *
 * The proxies.txt indexes used below are the country-pinned Residential Turbo
 * entries (5=DE/socks5, 6=DE/http, 7=FR/socks5, 8=DE/other session). Run
 * `node server.js proxies` to see the pool and adjust the indexes if needed.
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const CFG = path.join(ROOT, 'config.json');
const SECONDS = (() => {
  const i = process.argv.indexOf('--seconds');
  return i >= 0 ? Math.max(8, parseInt(process.argv[i + 1], 10) || 25) : 25;
})();
const QUICK = process.argv.includes('--quick');
const ONLY = (() => {
  const i = process.argv.indexOf('--only');
  if (i < 0) return null;
  return new Set(String(process.argv[i + 1] || '').split(',').map((s) => parseInt(s.trim(), 10)).filter(Number.isInteger));
})();
const URL_OVERRIDE = (() => {
  const i = process.argv.indexOf('--url');
  return i >= 0 ? process.argv[i + 1] : null;
})();

// ---- the matrix -----------------------------------------------------------
// args: CLI flags for `node server.js test`; cfg: config.json overrides
const TESTS = [
  { name: 'direct (control)', args: ['--direct'], cfg: {} },
  { name: 'DE socks5 xk6', args: ['--proxy', '5'], cfg: {} },
  { name: 'DE http xk6', args: ['--proxy', '6'], cfg: {} },
  { name: 'FR socks5 xk6', args: ['--proxy', '7'], cfg: {} },
  { name: 'DE socks5 hrdig', args: ['--proxy', '8'], cfg: {} },
  { name: 'DE socks5 + chrome131', args: ['--proxy', '5', '--target', 'chrome131'], cfg: {} },
  { name: 'DE socks5 + chrome123', args: ['--proxy', '5', '--target', 'chrome123'], cfg: {} },
  { name: 'DE socks5 + e5 off', args: ['--proxy', '5'], cfg: { handshake: { e5Style: 'off' } } },
  { name: 'DE socks5 + d9 on', args: ['--proxy', '5'], cfg: { handshake: { sendD9: true } } },
  { name: 'DE socks5 + no mouse', args: ['--proxy', '5', '--nosynth'], cfg: { handshake: { preAuthMouse: false } } },
  { name: 'DE socks5 + hold (spectate)', args: ['--proxy', '5', '--hold'], cfg: {} },
];
if (QUICK) TESTS.splice(4); // first 4: direct, DE socks, DE http, FR socks

function deepMerge(base, over) {
  const out = Array.isArray(base) ? base.slice() : { ...base };
  for (const k of Object.keys(over || {})) {
    if (over[k] && typeof over[k] === 'object' && !Array.isArray(over[k]) && base && typeof base[k] === 'object' && !Array.isArray(base[k])) {
      out[k] = deepMerge(base[k], over[k]);
    } else out[k] = over[k];
  }
  return out;
}

function parseLog(out) {
  const name = (out.match(/connected to .*? as "([^"]+)"/) || [])[1] || 'bot';
  const sevenC = /◀7c server confirm/.test(out);
  const worldStart = /alive — 0x02 world stream started/.test(out);
  const worldFrames = (out.match(/RX world \d+B/g) || []).length;
  const stalled = /world stream stalled/.test(out);
  const died = /died after \d+ms alive/.test(out);
  const invalid = /Invalid session|1008/.test(out);
  const onBoard = new RegExp(`leaderboard:.*\\b${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\(`).test(out);
  const lastWorld = Math.max(0, ...[...out.matchAll(/\[B0 \+(\d+)ms\] RX world/g)].map((m) => +m[1]));
  let verdict;
  if (!sevenC) verdict = 'NO-7C';
  else if (stalled || (died && worldFrames > 0)) verdict = 'STALL';
  else if (worldFrames >= 10 && onBoard) verdict = 'PASS';
  else if (worldFrames >= 10) verdict = 'PARTIAL';
  else verdict = 'SHORT';
  if (invalid) verdict += '/1008';
  return { name, sevenC, worldStart, worldFrames, stalled, died, invalid, onBoard, lastWorld, verdict };
}

function runTest(t, idx, logDir) {
  return new Promise((resolve) => {
    const base = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json.matrix-bak'), 'utf8'));
    const cfg = deepMerge(base, t.cfg);
    if (URL_OVERRIDE) cfg.testUrl = URL_OVERRIDE;
    fs.writeFileSync(CFG, JSON.stringify(cfg, null, 2));
    const args = [path.join(ROOT, 'server.js'), 'test', ...t.args];
    const child = spawn(process.execPath, args, { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* ignore */ } }, SECONDS * 1000);
    child.on('exit', () => {
      clearTimeout(timer);
      const logFile = path.join(logDir, `${String(idx).padStart(2, '0')}-${t.name.replace(/[^\w.-]+/g, '_')}.log`);
      fs.writeFileSync(logFile, out);
      resolve(parseLog(out));
    });
  });
}

(async () => {
  if (!fs.existsSync(CFG)) { console.error('config.json not found'); process.exit(1); }
  const bak = `${CFG}.matrix-bak`;
  if (!fs.existsSync(bak)) fs.copyFileSync(CFG, bak);
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const logDir = path.join(ROOT, 'logs', `matrix-${ts}`);
  fs.mkdirSync(logDir, { recursive: true });
  console.log(`proxy matrix — ${SECONDS}s per test, logs → ${path.relative(ROOT, logDir)}/`);
  console.log('the bot name is parsed from the log; "PASS" = 7c + continuous world + bot on the leaderboard\n');
  const rows = [];
  for (let i = 0; i < TESTS.length; i++) {
    if (ONLY && !ONLY.has(i)) continue;
    const t = TESTS[i];
    process.stdout.write(`[${String(i).padStart(2, '0')}] ${t.name.padEnd(28)} … `);
    const r = await runTest(t, i, logDir);
    rows.push({ i, ...r });
    console.log(`${r.verdict.padEnd(12)} 7c=${r.sevenC ? 'Y' : 'n'} world=${String(r.worldFrames).padStart(3)} board=${r.onBoard ? 'Y' : 'n'} last=${r.lastWorld}ms`);
  }
  console.log('\n' + '='.repeat(78));
  console.log('SUMMARY');
  console.log('='.repeat(78));
  for (const r of rows) {
    console.log(`  [${String(r.i).padStart(2, '0')}] ${r.name.padEnd(28)} ${r.verdict.padEnd(12)} world=${r.worldFrames} board=${r.onBoard ? 'Y' : 'n'}`);
  }
  const pass = rows.filter((r) => r.verdict === 'PASS');
  const stall = rows.filter((r) => r.verdict.startsWith('STALL'));
  console.log(`\n  PASS: ${pass.length}   STALL: ${stall.length}   total: ${rows.length}`);
  if (pass.some((r) => r.i === 0) && stall.length) {
    console.log('\n  → direct passes while proxy stalls: the protocol is fine, the kill is path-level.');
    console.log('    Next: compare the exits/paths in the rows above; the one that PASSes is the usable class.');
  }
  fs.copyFileSync(bak, CFG);
  fs.rmSync(bak, { force: true });
  console.log(`\nconfig.json restored. raw logs: ${path.relative(ROOT, logDir)}/`);
})().catch((e) => {
  console.error('matrix failed:', e.message);
  try { const bak = `${CFG}.matrix-bak`; if (fs.existsSync(bak)) { fs.copyFileSync(bak, CFG); fs.rmSync(bak, { force: true }); } } catch { /* ignore */ }
  process.exit(1);
});
