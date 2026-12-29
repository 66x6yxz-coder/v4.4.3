#!/usr/bin/env node
'use strict';
/*
 * tools/resid-research.js — v3.4.8 (2026-12-24, session 20): the residential
 * exit sweep, run FROM THE SANDBOX (impers npm works here — the direct smoke
 * run on 2026-12-24 proved the full stack: TLS chrome131 → 7A → 7B → 7d →
 * e5 → 68 → 7e → 7c → leaderboard from a datacenter IP, then post-7c ghost).
 *
 * WHAT IT DOES
 *   For each generated geekproxy session spec:
 *     1. curls ip-api THROUGH that exact session → exit IP, ASN, mobile/
 *        proxy/hosting flags (the SAME session id is reused for the join, so
 *        the audited exit IS the join exit)
 *     2. writes a throwaway config (proxiesFile → temp file with ONE entry,
 *        hubPort → 5577+i to avoid the sandbox's busy 5000/5001) — the real
 *        proxies.txt and config.json are NEVER touched
 *     3. spawns `node server.js test --proxy 0 --config <tmp>` for N seconds
 *     4. parses the log into a DEATH STAGE + verdict per exit
 *   Prints a correlation table: verdict × (country, ASN, mobile flag, port).
 *
 * USAGE
 *   node tools/resid-research.js                  # default 12-exit sweep
 *   node tools/resid-research.js --seconds 40     # per-test wall clock
 *   node tools/resid-research.js --countries DE,FR
 *   node tools/resid-research.js --sessions s20a,s20b   # explicit ids
 *   node tools/resid-research.js --soak 180       # re-run winners for N s
 *
 * DEATH STAGES (in order; the highest one reached is reported)
 *   no-tls       curl couldn't establish TLS/WS through the exit
 *   no-7A        connected + join sent, challenge never arrived
 *   no-7c        answered 7A + sent 7d/7e, server never confirmed
 *   7c-ghost     7c confirm + world started, stream stalled (the ghost)
 *   short-life   world flowed > 6.5s but < half the window, then died
 *   alive        world still flowing when the test window ended
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn, spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const SECONDS = (() => { const i = process.argv.indexOf('--seconds'); return i >= 0 ? Math.max(15, parseInt(process.argv[i + 1], 10) || 40) : 40; })();
const COUNTRIES = (() => { const i = process.argv.indexOf('--countries'); return i >= 0 ? String(process.argv[i + 1] || '').split(',').map((s) => s.trim()).filter(Boolean) : null; })();
const USER = 'gtp319ad3c3-package-standard';
const PASS = '773b9d81';
const HOST = 'rst.geekproxy.net';

// session plan: [tag, country (null = unpinned worldwide), port, proto]
function plan() {
  const fixed = [
    ['de-socks', 'de', 1080, 'socks5'],
    ['de-http', 'de', 8989, 'http'],
    ['fr-socks', 'fr', 1080, 'socks5'],
    ['fr-http', 'fr', 8989, 'http'],
    ['gb-socks', 'gb', 1080, 'socks5'],
    ['nl-socks', 'nl', 1080, 'socks5'],
    ['pl-socks', 'pl', 1080, 'socks5'],
    ['es-socks', 'es', 1080, 'socks5'],
    ['ww-socks', null, 1080, 'socks5'],
    ['ww-http', null, 8989, 'http'],
    ['us-socks', 'us', 1080, 'socks5'],
    ['de2-socks', 'de', 1080, 'socks5'],
  ];
  return (COUNTRIES ? fixed.filter((f) => COUNTRIES.some((c) => f[0].startsWith(c.toLowerCase()))) : fixed)
    .map((f, i) => ({ tag: f[0], country: f[1], port: f[2], proto: f[3], id: `s20${String(i).padStart(2, '0')}${Math.random().toString(36).slice(2, 6)}` }));
}

function usernameFor(e) {
  let u = USER;
  if (e.country) u += `-country-${e.country}`;
  u += `-session-${e.id}-time-30`;
  return u;
}

function proxyLine(e) {
  return `${e.proto}://${encodeURIComponent(usernameFor(e))}:${PASS}@${HOST}:${e.port}`;
}

function auditExit(e) {
  const px = e.proto === 'http' ? 'http' : 'socks5h';
  const r = spawnSync('curl', ['-s', '--max-time', '20', '-x', `${px}://${usernameFor(e)}:${PASS}@${HOST}:${e.port}`,
    'http://ip-api.com/json/?fields=status,country,city,isp,org,as,mobile,proxy,hosting,query'], { encoding: 'utf8' });
  try { return JSON.parse(r.stdout || '{}'); } catch { return { status: `unparsed: ${(r.stdout || r.stderr || '').slice(0, 80)}` }; }
}

function parseLog(out) {
  const name = (out.match(/connected to .*? as "([^"]+)"/) || [])[1] || 'bot';
  const tlsOk = /TLS chrome\d+\w* \(Chrome/.test(out);
  const connected = /connected to wss:/.test(out);
  const got7A = /◀7A ver=/.test(out);
  const sevenC = /◀7c server confirm/.test(out);
  const worldStart = /alive — 0x02 world stream started/.test(out);
  const worldFrames = (out.match(/RX world \d+B/g) || []).length;
  const stalled = /world stream stalled/.test(out);
  const diedAt = (out.match(/died after (\d+)ms alive \(([^)]+)\)/) || []);
  const invalid = /Invalid session|1008/.test(out);
  const onBoard = new RegExp(`leaderboard:.*\\b${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\(`).test(out);
  const lastWorld = Math.max(0, ...[...out.matchAll(/\[B0 \+(\d+)ms\] RX world/g)].map((m) => +m[1]));
  const firstRtt = +(out.match(/first-ping RTT (\d+)ms/) || [])[1] || null;
  let stage = 'no-tls';
  if (tlsOk) stage = 'no-ws';
  if (connected) stage = 'no-7A';
  if (got7A) stage = 'no-7c';
  if (sevenC) stage = 'no-world';
  if (worldStart) stage = stalled || (diedAt[1] && +diedAt[1] < SECONDS * 500) ? '7c-ghost' : 'alive';
  if (worldStart && !stalled && diedAt[1] && +diedAt[1] >= SECONDS * 500) stage = 'short-life';
  let verdict = stage;
  if (invalid) verdict += '/1008';
  return { name, tlsOk, connected, got7A, sevenC, worldStart, worldFrames, stalled, diedMs: diedAt[1] ? +diedAt[1] : null, diedWhy: diedAt[2] || null, invalid, onBoard, lastWorld, firstRtt, stage, verdict };
}

function runJoin(e, idx, logDir, seconds) {
  return new Promise((resolve) => {
    const tmpCfgPath = path.join(os.tmpdir(), `resid-cfg-${e.id}.json`);
    const tmpPxPath = path.join(os.tmpdir(), `resid-px-${e.id}.txt`);
    const base = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
    base.proxies = [];
    base.proxiesFile = tmpPxPath;
    base.hubPort = 5600 + idx;
    fs.writeFileSync(tmpCfgPath, JSON.stringify(base, null, 2));
    fs.writeFileSync(tmpPxPath, proxyLine(e) + '\n');
    const child = spawn(process.execPath, [path.join(ROOT, 'server.js'), 'test', '--proxy', '0', '--config', tmpCfgPath],
      { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* */ } }, seconds * 1000);
    child.on('exit', () => {
      clearTimeout(timer);
      const logFile = path.join(logDir, `${String(idx).padStart(2, '0')}-${e.tag}-${e.id}.log`);
      fs.writeFileSync(logFile, out);
      try { fs.unlinkSync(tmpCfgPath); fs.unlinkSync(tmpPxPath); } catch { /* */ }
      resolve(parseLog(out));
    });
  });
}

(async () => {
  const entries = plan();
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const logDir = path.join(ROOT, 'logs', `resid-${ts}`);
  fs.mkdirSync(logDir, { recursive: true });
  console.log(`residential exit sweep — ${entries.length} fresh sessions, ${SECONDS}s per join, logs → ${logDir}\n`);
  const rows = [];
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    process.stdout.write(`[${i + 1}/${entries.length}] ${e.tag} (${e.proto}:${e.port}) … `);
    const ip = auditExit(e);
    const p = await runJoin(e, i, logDir, SECONDS);
    rows.push({ ...e, ip, ...p });
    console.log(`${(ip.query || '?').padEnd(16)} ${String(ip.as || '').replace(/AS\d+ /, '').slice(0, 28).padEnd(28)} m:${ip.mobile ? 1 : 0} px:${ip.proxy ? 1 : 0} h:${ip.hosting ? 1 : 0} → ${p.verdict.padEnd(10)} frames:${p.worldFrames} last:${p.lastWorld}ms${p.firstRtt ? ` rtt:${p.firstRtt}` : ''}`);
  }
  // ---- correlation summary ----
  console.log('\n==== VERDICT × EXIT CLASS ====');
  const by = (f) => rows.reduce((m, r) => { const k = f(r); (m[k] = m[k] || []).push(r); return m; }, {});
  for (const [label, f] of [['country', (r) => (r.ip.country || '?')], ['mobile', (r) => (r.ip.mobile ? 'mobile' : 'fixed')], ['port', (r) => r.port], ['stage', (r) => r.stage]]) {
    const m = by(f);
    console.log(`-- by ${label}:`);
    for (const k of Object.keys(m).sort()) {
      const g = m[k];
      const alive = g.filter((r) => r.stage === 'alive' || r.stage === 'short-life').length;
      console.log(`   ${k.padEnd(24)} n=${g.length}  alive-ish=${alive}  stages: ${[...new Set(g.map((r) => r.stage))].join(',')}`);
    }
  }
  const winners = rows.filter((r) => r.stage === 'alive' || r.stage === 'short-life');
  console.log(`\nWINNERS (kept world flowing): ${winners.length ? winners.map((w) => `${w.tag}/${w.id} → ${w.ip.query}`).join(', ') : 'none'}`);
})();
