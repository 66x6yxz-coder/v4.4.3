#!/usr/bin/env node
'use strict';
/*
 * tools/exit-sweep.js — v3.4.8 (2026-12-24): sample MANY exits of ONE proxy
 * line, one game dial each, and tabulate the server's verdict per exit.
 *
 * WHY: every ghost so far was observed through pool/relay exits, but nobody
 * ever checked whether the VERDICT VARIES across exits of the same pool with
 * the same client. If some exits pass and others ghost → the kill is per-IP
 * intelligence (reputation feeds) → hunt for clean exits. If ALL exits give
 * the identical verdict → the kill is the delivery path itself (relay TCP
 * stack / shared-pool session heuristics) → no pool exit will ever work and
 * the answer is topology (own/friend IPs), not proxy shopping.
 *
 * Rotating mode (no session/time segments in the username) gives a fresh
 * exit per dial — also sidesteps the ~50s per-IP penalty window, since each
 * dial presents a new IP.
 *
 * USAGE
 *   node tools/exit-sweep.js --line "socks5://user:pass@host:port" --rounds 6
 *   node tools/exit-sweep.js --direct                 # control: no proxy
 *   node tools/exit-sweep.js --rounds 6               # uses proxies.txt line 0
 *   node tools/exit-sweep.js --seconds 20             # per-dial wall clock
 *
 * Per round it: (1) asks ip-api what the exit looks like (through the proxy),
 * (2) spawns `node server.js test --config <tmp> --proxy 0` pinned to that
 * ONE line, (3) parses the log for the verdict markers, (4) prints a row.
 * Raw logs go to logs/exit-sweep-<ts>/.
 *
 * VERDICT MARKERS (lib/bot.js wording)
 *   NO-7A     no challenge within the window  — pre-auth refusal (IP list)
 *   1008      closed with "Invalid session"   — hard kick (IP list, level 2)
 *   GHOST     ◀7c + world started, then "world stream stalled >6.5s"
 *   PASS      7c + world frames flowing to the end of the round
 *   DIAL-FAIL TLS/proxy error before the game server answered
 */

const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const arg = (name, def) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : def;
};
const has = (name) => process.argv.includes(`--${name}`);
const ROUNDS = parseInt(arg('rounds', '1'), 10) || 1;
const SECONDS = Math.max(10, parseInt(arg('seconds', '20'), 10) || 20);
const GAP = Math.max(0, parseInt(arg('gap', '8'), 10) || 8); // pause BETWEEN rounds — the gateway throttles bursts
const LINE = has('direct') ? null : arg('line');
const DIRECT = has('direct');

// proxy line resolution: --line, else proxies.txt entry 0 (non-comment)
function resolveLine() {
  if (DIRECT) return null;
  if (LINE) return LINE;
  const txt = fs.readFileSync(path.join(ROOT, 'proxies.txt'), 'utf8');
  const first = txt.split(/\r?\n/).find((l) => l.trim() && !l.trim().startsWith('#'));
  if (!first) { console.error('no --line and proxies.txt has no entries'); process.exit(1); }
  return first.trim();
}

function geoThrough(line) {
  try {
    const u = new URL(line);
    const kind = u.protocol === 'socks5:' || u.protocol === 'socks5h:' ? 'socks5h' : 'http';
    const args = ['-s', '--proxy-user', `${decodeURIComponent(u.username)}:${decodeURIComponent(u.password || '')}`,
      '--max-time', '12', '--proxy', `${kind}://${u.host}`,   // u.host ALREADY includes the port
      'http://ip-api.com/json/?fields=status,query,countryCode,city,isp,as,mobile,proxy,hosting'];
    const r = spawnSync('curl', args, { encoding: 'utf8', timeout: 15000 });
    const i = (r.stdout || '').indexOf('{');
    if (i < 0) return { status: 'geo-failed' };
    return JSON.parse(r.stdout.slice(i));
  } catch (e) { return { status: 'geo-error' }; }
}

function parseLog(out) {
  const sevenA = /RX challenge\(7A\)/.test(out);
  const sevenC = /◀7c server confirm/.test(out);
  const worldStart = /alive — 0x02 world stream started/.test(out);
  const worldFrames = (out.match(/RX world \d+B/g) || []).length;
  const stalled = /world stream stalled/.test(out);
  const kicked = /1008|Invalid session/i.test(out);
  const refused = /no challenge|challenge timeout/i.test(out);
  const tlsFail = /utls\/\w+ failed|connect failed via all transports/.test(out);
  const name = (out.match(/connected to .*? as "([^"]+)"/) || [])[1] || '';
  const onBoard = name && new RegExp(`leaderboard:.*\\b${name}\\(`).test(out);
  const lastWorldMs = Math.max(0, ...[...out.matchAll(/\[B0 \+(\d+)ms\] RX world/g)].map((m) => +m[1]));
  let verdict;
  if (tlsFail) verdict = 'DIAL-FAIL';
  else if (!sevenA) verdict = refused ? 'NO-7A' : 'NO-7A';
  else if (kicked) verdict = '1008-KICK';
  else if (!sevenC) verdict = 'NO-7C';
  else if (stalled) verdict = 'GHOST';
  else if (worldFrames >= 25 && onBoard) verdict = 'PASS';
  else if (worldFrames >= 25) verdict = 'ALIVE';
  else verdict = `SHORT(${worldFrames})`;
  return { name, sevenA, sevenC, worldFrames, stalled, kicked, onBoard, lastWorldMs, verdict };
}

function runOnce(label, logDir, idx) {
  const tmpCfg = '/tmp/exit-sweep-config.json';
  const tmpTxt = '/tmp/exit-sweep-proxies.txt';
  const base = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
  if (DIRECT) {
    base.proxies = [];
    base.proxiesFile = '';
  } else {
    base.proxies = [];
    base.proxiesFile = tmpTxt;
    fs.writeFileSync(tmpTxt, resolveLine() + '\n');
  }
  fs.writeFileSync(tmpCfg, JSON.stringify({ ...base, testMode: true, verbose: true, count: 1 }, null, 2));
  const args = [path.join(ROOT, 'server.js'), 'test', '--config', tmpCfg];
  if (DIRECT) args.push('--direct');
  else args.push('--proxy', '0');
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch { } }, SECONDS * 1000);
    child.on('exit', () => {
      clearTimeout(t);
      fs.writeFileSync(path.join(logDir, `${String(idx).padStart(2, '0')}-${label.replace(/[^\w.-]+/g, '_')}.log`), out);
      resolve(parseLog(out));
    });
  });
}

(async () => {
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const logDir = path.join(ROOT, 'logs', `exit-sweep-${ts}`);
  fs.mkdirSync(logDir, { recursive: true });
  console.log(`exit sweep — ${DIRECT ? 'DIRECT control' : resolveLine().replace(/:[^:@/]+@/, ':***@')}`);
  console.log(`rounds=${ROUNDS} seconds=${SECONDS} logs → ${path.relative(ROOT, logDir)}/\n`);
  const rows = [];
  for (let i = 0; i < ROUNDS; i++) {
    if (i > 0 && GAP) await new Promise((r) => setTimeout(r, GAP * 1000));
    const geo = DIRECT ? { query: 'direct', countryCode: 'SB', city: 'sandbox', isp: 'sandbox' } : geoThrough(resolveLine());
    process.stdout.write(`[${String(i).padStart(2, '0')}] exit=${String(geo.query || '?').padEnd(16)} ${String(geo.countryCode || '?').padEnd(3)} ${String(geo.city || '').padEnd(14)} ${String(geo.isp || '').slice(0, 24).padEnd(24)} … `);
    const r = await runOnce(`${String(geo.query || 'direct').replace(/\./g, '-')}-${i}`, logDir, i);
    rows.push({ i, geo, ...r });
    console.log(`${r.verdict.padEnd(12)} 7c=${r.sevenC ? 'Y' : 'n'} world=${String(r.worldFrames).padStart(3)} last=${r.lastWorldMs}ms`);
  }
  console.log('\n' + '='.repeat(100));
  const tally = {};
  for (const r of rows) tally[r.verdict] = (tally[r.verdict] || 0) + 1;
  console.log('TALLY:', Object.entries(tally).map(([k, v]) => `${k}×${v}`).join('  '));
  const uniq = new Set(rows.map((r) => r.verdict));
  if (uniq.size === 1 && !DIRECT) {
    console.log('\n→ IDENTICAL verdict on every exit: the kill is PATH-level (relay/pool), not per-IP. Pool shopping will not help.');
  } else if (uniq.size > 1) {
    console.log('\n→ VERDICT VARIES by exit: the kill is per-IP intelligence. Clean exits may exist — re-sweep with more rounds.');
  }
})();
