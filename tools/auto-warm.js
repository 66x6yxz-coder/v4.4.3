#!/usr/bin/env node
'use strict';
/*
 * tools/auto-warm.js — v4.2.0: warm EVERY exit in the pool automatically.
 * v4.2.2: exit-CLASS gate before the NSL spend (see the class note below).
 * v4.3.0: RESTART-REVIVE — a warm exit whose jar record hit its TTL does
 *      NOT re-pay NSL on the next boot: one free page GET (boot-warm
 *      --verify-only) checks the stored clearance; 200 → re-arm + skip.
 *      Warm verdicts now also sync into exits.json, so the hub's [exits]
 *      banner and the warm-first scheduler see what this tool proved (the
 *      11:24 run showed "0 warm · 6 cold" seconds after auto-warm said
 *      5 warm — two truths, one file now). And NSL solving works for ANY
 *      explicit-scheme line: the solver API accepts http/https/socks4/
 *      socks5, so non-geekproxy lines (webshare & friends) solve through
 *      their own URL.
 * v4.3.1: PHASE-1 PARALLELISM + LEAN WARM. The old phase 1 was strictly
 *      sequential (geo+solve+wire ≈ 30-45 s per exit → 50 exits ≈ 30+ min).
 *      NSL's own rate-limit docs (live-read 2026-12-27) allow it: the CPM
 *      limit is PER API KEY with NO fixed concurrency cap and a 429 costs
 *      nothing — so phase 1 now runs `warmSolveConcurrency` lanes (default
 *      4; 50 exits ≈ 5 min). Solves write per-exit session files (--out)
 *      and jar writes are serialized, so lanes cannot clobber each other.
 *      LEAN WARM (config `warmLean`, or --lean/--no-lean): skips the JS/CSS
 *      asset fetches in boot-warm — the Dec-26 evidence says the clearance,
 *      not the asset replay, is what earns the join (see phase 2 below).
 *
 * What the user asked for: "does it take all proxies and do the warming thing
 * dynamically for each proxy, automatically, when I run node server.js?"
 *
 * This is the orchestrator server.js calls before the bots dial. Per exit
 * (pool = config.json `proxies` + proxies.txt, session-aware dedup, same
 * order the BotManager uses):
 *
 *   1. cookie jar check — a FRESH cf_clearance record for this exit?
 *   1b. v4.3.0 restart-revive (warm <45 min ago, record exists but expired):
 *      ONE page GET through the exit with the stored cookie (free). 200 →
 *      re-arm the record (warmReviveTtlMs, default 10 min) and skip the
 *      solve AND the replay. 403 → the clearance is really dead → solve.
 *   1c. v4.2.2 exit-CLASS gate (solvable, no fresh cookie): resolve the exit's
 *      real IP + org/asn via ip-api (through the SOCKS port) BEFORE paying
 *      NSL. BUSINESS-CARRIER / HOSTING / proxy-flagged exits get their solve
 *      + warm SKIPPED — the 2026-12-26 A/B proved the game server silently
 *      drops their joins and blocklists the IP, so a solve on them is $0.001
 *      burned. NOT a pool cap: bots still dial every proxies.txt line; the
 *      gate only refuses to SPEND on a class that cannot join. --class-off
 *      disables it.
 *   2. no fresh record + geekproxy-shaped line → NSL solve (~$0.001, billed
 *      only on success) through the gateway's HTTP port 8989, resolve the
 *      real exit IP (ip-api through the SOCKS port), wire the clearance
 *      into the jar (scripts/nsl-wire.mjs).
 *   3. boot-warm through the exit (tools/boot-warm.js — page + assets +
 *      servers list + RTDB socket, ~150KB): this is the replay that earns
 *      the exit its trust mark.
 *   4. remember the warm in tools/.auto-warm.json — exits warmed <45 min
 *      ago WITH a still-fresh (or re-armed) cookie are skipped on the next
 *      boot (no re-solve, no re-replay). --force overrides. A plain skip no
 *      longer extends the 45 min window (nothing was verified); a revive
 *      does (the exit just served a CF-cleared page through the exit).
 *   5. write the verdicts into exits.json (pass marks) so `node server.js
 *      exits` and the hub banner agree with this tool.
 *
 * Usage:
 *   node tools/auto-warm.js                # whole pool
 *   node tools/auto-warm.js --only 0,3,5   # specific pool indices
 *   node tools/auto-warm.js --force        # re-warm even fresh exits
 *   node tools/auto-warm.js --at-once 4    # parallel boot-warms (config warmAtOnce, default 6)
 *   node tools/auto-warm.js --solve-concurrency 8   # parallel geo+solve lanes (config warmSolveConcurrency, default 4)
 *   node tools/auto-warm.js --lean         # skip the JS/CSS asset fetches (~40KB/exit instead of ~150KB)
 *   node tools/auto-warm.js --no-lean      # force the full replay
 *   node tools/auto-warm.js --solve-off    # never call NSL (jar-only mode)
 *   node tools/auto-warm.js --class-off    # spend even on hosting/proxy-flagged exits
 *
 * Exit code 0 = every exit is either warm, skipped-fresh, revived, or
 * degraded-but-alive; 1 = at least one exit could not be warmed (no cookie
 * and no solve).
 */
require('../lib/impers-cache');

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const readline = require('readline');

const ROOT = path.join(__dirname, '..');
const { parseProxy } = require('../lib/manager');
const { keyOf, shortKey, ExitRegistry } = require('../lib/exits');
const cookies = require('../lib/cookies');

const STATE_FILE = path.join(__dirname, '.auto-warm.json');
const WARM_FRESH_MS = 45 * 60 * 1000; // matches the measured warm duration (>=47 min)
const GEE_HTTP_PORT = 8989;           // geekproxy: solve through the HTTP port (proven path)
const { classBad, verdict: classVerdict } = require('./ip-quality'); // v4.2.2 gate

const t0 = Date.now();
const say = (s) => console.log(`[auto-warm +${((Date.now() - t0) / 1000).toFixed(1)}s] ${s}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const randInt = ([lo, hi]) => lo + Math.floor(Math.random() * (hi - lo + 1));

// randomized pacing (v4.2.1, user request: "connect each one by one or
// randomly, still fast, but not obviously rhythmic"). Defaults: 1.5–6 s
// between NSL solves, 0–5 s before each boot-warm replay. Override in
// config.json: { "warmSolveGapMs": [1500,6000], "warmJitterMs": [0,5000] }
function warmCfg() {
  try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8')) || {}; } catch { return {}; }
}
const SOLVE_GAP = warmCfg().warmSolveGapMs || [1500, 6000];
const WARM_JITTER = warmCfg().warmJitterMs || [0, 5000];
// v4.3.0: how long a VERIFIED-alive clearance is trusted after a revive —
// the page GET proves it NOW; cf_clearance TTLs are ~30 min from ISSUE, so
// 10 min per verification window is the honest bound. Each boot re-verifies.
const REVIVE_TTL_MS = warmCfg().warmReviveTtlMs || 10 * 60 * 1000;
// v4.3.1 knobs:
//   warmSolveConcurrency — parallel geo+solve+wire lanes for phase 1.
//     NSL rate-limit docs (2026-12-27): the limit is PER KEY (CPM bucket, no
//     concurrency cap, 429 = free retry) — lanes are safe at any provider.
//   warmAtOnce — parallel boot-warm lanes for phase 2 (was hardcoded 3).
//   warmLean — skip the JS/CSS asset fetches in the boot-warm replay.
//     Evidence this is safe: the 2026-12-26 v4.2.0 run left 5/9 exits
//     "degraded" (camlan page 403-challenged → NO page-200 and NO assets
//     were ever replayed through them), and n23w6/y7/w9 — all degraded —
//     are the same exits that played full healthy rounds the next morning
//     (session 24: n23w9 310 s + clean reset rejoin, and its warm had even
//     ended on a drifted datacenter IP). The clearance minted through the
//     exit + the exit's CLASS is what the join rides on.
const SOLVE_CONC_DEFAULT = warmCfg().warmSolveConcurrency || 4;
const WARM_AT_ONCE_DEFAULT = warmCfg().warmAtOnce || 6;
const WARM_LEAN_DEFAULT = warmCfg().warmLean === true;

function flag(name, dflt) {
  const a = process.argv.find((x) => x.startsWith(`--${name}`));
  if (!a) return dflt;
  const eq = a.indexOf('=');
  if (eq > 0) return a.slice(eq + 1);
  const nxt = process.argv[process.argv.indexOf(a) + 1];
  return (nxt && !nxt.startsWith('--')) ? nxt : dflt;
}
const has = (name) => process.argv.some((x) => x === `--${name}` || x.startsWith(`--${name}=`));

function loadState() { try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) || {}; } catch { return {}; } }
function saveState(s) { try { fs.writeFileSync(STATE_FILE, JSON.stringify(s, null, 2)); } catch { /* best effort */ } }

// ---- pool: config.json `proxies` + proxies.txt, session-aware (keyOf) ------
function loadPool() {
  let cfg = {};
  try { cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8')) || {}; } catch { /* no config.json */ }
  const raws = [];
  const push = (line) => { line = String(line || '').trim(); if (line && !line.startsWith('#') && !line.startsWith('//')) raws.push(line); };
  (Array.isArray(cfg.proxies) ? cfg.proxies : []).forEach(push);
  const file = cfg.proxiesFile === '' ? '' : (cfg.proxiesFile != null ? String(cfg.proxiesFile) : 'proxies.txt');
  if (file) {
    const abs = path.isAbsolute(file) ? file : path.join(ROOT, file);
    try { String(fs.readFileSync(abs, 'utf8')).split(/\r?\n/).forEach(push); } catch { /* no file */ }
  }
  const pool = [];
  const seen = new Set();
  for (const raw of raws) {
    const p = parseProxy(raw);
    if (!p || !p.host || !p.port) continue;
    const k = keyOf(p);
    if (seen.has(k)) continue; // config.json wins over a txt duplicate
    seen.add(k);
    pool.push({ raw, parsed: p, key: k });
  }
  return pool;
}

// ---- one child process, output lines prefixed with the exit's short key ----
function run(script, args, tag, timeoutMs) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script, ...args], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    const pump = (stream, isErr) => {
      readline.createInterface({ input: stream }).on('line', (line) => {
        out += line + '\n';
        console.log(`${isErr ? '!' : ''}${tag} ${line}`);
      });
    };
    pump(child.stdout, false);
    pump(child.stderr, true);
    const killer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* already gone */ } }, timeoutMs);
    child.on('exit', (code, sig) => { clearTimeout(killer); resolve({ code: sig ? 1 : code, out }); });
    child.on('error', (e) => { clearTimeout(killer); resolve({ code: 1, out: out + String(e.message) }); });
  });
}

// ---- real exit IP + org/asn behind this sticky session (ip-api via the
// SOCKS port). Returns the full geo record (status,query,countryCode,city,
// isp,org,as,mobile,proxy,hosting) or null when the tunnel is silent.
// v4.3.1: ASYNC (spawn, not spawnSync) — spawnSync blocked the whole Node
// event loop for up to 16 s, which would make parallel lanes meaningless. ----
const GEO_FIELDS = 'status,query,countryCode,city,isp,org,as,mobile,proxy,hosting';
function exitGeoVia(p) {
  const { spawn } = require('child_process');
  const tryOne = (kind) => new Promise((resolve) => {
    const args = ['-s', '-S', '--max-time', '12', '--proxy', `${kind}://${p.host}:${p.port}`];
    if (p.username) args.splice(2, 0, '--proxy-user', `${p.username}:${p.password || ''}`);
    args.push(`http://ip-api.com/json/?fields=${GEO_FIELDS}`);
    let out = '';
    let settled = false;
    const fin = (v) => { if (!settled) { settled = true; clearTimeout(kill); resolve(v); } };
    let child;
    try { child = spawn('curl', args, { stdio: ['ignore', 'pipe', 'pipe'] }); } catch { return resolve(null); }
    const kill = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } fin(null); }, 16000);
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('error', () => fin(null));
    child.on('close', () => {
      const i = out.indexOf('{');
      if (i < 0) return fin(null);
      try {
        const g = JSON.parse(out.slice(i));
        if (g && g.status === 'success' && g.query) return fin(g);
      } catch { /* fall through */ }
      fin(null);
    });
  });
  return (async () => {
    const kinds = p.protocol === 'http' ? ['http'] : ['socks5h', 'http'];
    for (const kind of kinds) { const g = await tryOne(kind); if (g) return g; }
    return null;
  })();
}

// ---- can NSL solve this line? ---------------------------------------------
// geekproxy shape (session word in the user): solve through the gateway's
// HTTP port — the proven path (same session word = same exit on either
// port, and the HTTP port is what the solver has always succeeded on).
// v4.3.0: ANY explicit-scheme line (http/https/socks4/socks5) is also
// solvable, through its own URL — the NSL API accepts all four schemes
// (docs regex: (http|https|socks4|socks5)://(user:pass@)?host:port), so
// webshare/socks5-only providers work without the dual-port trick. Bare
// host:port lines (protocol 'auto') stay manual: the scheme would be a
// guess, and we refuse to bill $0.001 on a guess.
function sidOf(p) {
  const m = /-session-([^-]+?)(?:-time-\d+)?$/.exec(String(p.username || ''));
  return m ? m[1] : null;
}
function geekShaped(p) {
  return Boolean(sidOf(p) && (/geekproxy/i.test(String(p.host)) || /-session-/.test(String(p.username || ''))));
}
function solvable(p) {
  if (geekShaped(p)) return true;
  return /^(https?|socks4|socks5)$/.test(String(p.protocol || '')) && Boolean(p.host && p.port);
}
// the proxy URL handed to NSL: geekproxy → HTTP 8989 (proven); any other
// explicit-scheme line → its own scheme/port (webshare socks5, plain http, …)
function solveUrlOf(p) {
  const auth = p.username ? `${encodeURIComponent(p.username)}:${encodeURIComponent(p.password || '')}@` : '';
  if (geekShaped(p)) return `http://${auth}${p.host}:${p.protocol === 'http' ? p.port : GEE_HTTP_PORT}`;
  return `${p.protocol}://${auth}${p.host}:${p.port}`;
}

async function main() {
  const pool = loadPool();
  if (!pool.length) { console.log('[auto-warm] proxy pool is EMPTY — nothing to warm (fill config.json proxies and/or proxies.txt)'); process.exit(0); }

  const only = flag('only', null);
  let chosen = pool;
  if (only) {
    const idx = new Set(String(only).split(',').map((s) => parseInt(s.trim(), 10)).filter(Number.isFinite));
    chosen = pool.filter((_, i) => idx.has(i));
  }
  const force = has('force');
  const solveOff = has('solve-off');
  const classOff = has('class-off'); // v4.2.2: spend-gate bypass (pool is NEVER capped)
  const atOnce = Math.max(1, parseInt(String(flag('at-once', WARM_AT_ONCE_DEFAULT)), 10) || WARM_AT_ONCE_DEFAULT);
  const solveConc = Math.max(1, parseInt(String(flag('solve-concurrency', SOLVE_CONC_DEFAULT)), 10) || SOLVE_CONC_DEFAULT);
  // v4.3.1 lean warm: --lean / --no-lean force it one way; otherwise config warmLean
  const lean = has('lean') ? true : (has('no-lean') ? false : WARM_LEAN_DEFAULT);
  const state = loadState();

  console.log(`[auto-warm] pool: ${pool.length} exit(s)${only ? ` — only [${only}]` : ''} · fresh window ${Math.round(WARM_FRESH_MS / 60000)} min · solve lanes ${solveConc} · boot-warm lanes ${atOnce} · replay ${lean ? 'LEAN (no JS/CSS assets, ~40KB/exit)' : 'full (~150KB/exit)'}${solveOff ? ' · NSL solving OFF' : ''}`);
  for (let i = 0; i < pool.length; i++) {
    const p = pool[i].parsed;
    const kind = geekShaped(p)
      ? 'solvable (geekproxy via HTTP 8989)'
      : (solvable(p) ? `solvable (own ${p.protocol}:// URL — NSL accepts socks5)` : 'NOT solvable (bare host:port — no scheme to bill against)');
    console.log(`  [${i}] ${shortKey(pool[i].key)}  ${p.protocol}://${p.host}:${p.port}  ${kind}`);
  }
  // v4.2.1: say what this boot will COST before it spends it — a cold 29-exit
  // pool is 29 solves (~$0.03) and the user's balance ran dry mid-boot once.
  // v4.3.0: this is now an UPPER BOUND — warm-recently exits get the free
  // revive probe first and drop out of the bill when the clearance is alive.
  const willSolve = solveOff ? 0 : chosen.filter((e) => !cookies.forProxy(e.parsed)).length;
  if (willSolve) {
    console.log(`[auto-warm] this boot needs up to ${willSolve} NSL solve(s) ≈ $${(willSolve * 0.001).toFixed(3)} (billed only on success; revive-verified exits cost $0; top up at nslsolver.com when the balance runs low) — pacing: ${solveConc} parallel lane(s), random ${SOLVE_GAP[0] / 1000}-${SOLVE_GAP[1] / 1000}s gap per lane between solves, ${WARM_JITTER[0] / 1000}-${WARM_JITTER[1] / 1000}s warm-start jitter. NSL's rate limit is PER KEY (CPM bucket, no concurrency cap; a 429 is a free retry).`);
  } else if (chosen.length) {
    console.log(`[auto-warm] no solves needed this boot — every chosen exit has a fresh cf_clearance (state + jar carry over)`);
  }

  const results = [];
  // ---- v4.3.1 phase 1: geo + NSL solve + wire in PARALLEL LANES ------------
  // The old loop was strictly sequential (~30-45 s per exit: geo + 13-25 s
  // solve + wire + a 1.5-6 s gap), which made a 50-exit pool take 30+ min.
  // NSL's rate-limit docs allow parallel solving (per-KEY CPM bucket, no
  // concurrency cap; a 429 is free and retried inside nsl-solve.mjs), so we
  // run `solveConc` lanes instead. Lane integrity:
  //   - each solve writes its OWN session file (nsl-solve.mjs --out) and
  //     wires from it (nsl-wire.mjs --session) — no shared nsl-session.json
  //   - every cookies.json write (wire / reArm) is serialized through
  //     withJar — parallel children cannot interleave read-modify-write
  //   - the random inter-solve gap stays, per lane, keeping the solve
  //     stream rhythm-free
  let solveCursor = 0;
  let remainingSolves = willSolve;
  let jarChain = Promise.resolve();
  const withJar = (fn) => { const p = jarChain.then(fn); jarChain = p.catch(() => {}); return p; };

  async function processExit(entry, idx) {
    const tag = shortKey(entry.key);
    const jar = cookies.forProxy(entry.parsed);
    const st = state[entry.key];
    const warmFresh = st && st.ok && (Date.now() - (st.at || 0)) < WARM_FRESH_MS;
    if (jar && warmFresh && !force) {
      say(`${tag} SKIP — boot-warmed ${Math.round((Date.now() - st.at) / 60000)} min ago and cf_clearance still fresh (no solve, no replay — restart is FREE)`);
      // v4.3.0: a plain skip verifies NOTHING, so it must NOT extend the
      // 45-min warm window (the old code stamped at:Date.now() here, letting
      // a chain of restarts keep a long-dead warm "fresh" forever)
      results.push({ ...entry, verdict: 'skipped-fresh', exitIp: st.exitIp || (jar.exitIp || null), warmAt: st.at });
      return;
    }
    if (jar) {
      say(`${tag} cookie jar has a fresh cf_clearance (${Math.round(jar.ageMs / 1000)}s old) — no solve needed`);
      results.push({ ...entry, verdict: 'jar', exitIp: jar.exitIp || null });
      return;
    }
    // ---- v4.3.0 RESTART-REVIVE: warm recently, jar record expired ----------
    // The 280 s jar TTL is deliberately conservative; the clearance itself
    // usually outlives it. Before paying NSL again, ONE page GET through the
    // exit with the STORED (stale) cookie answers it for free: 200 → alive
    // → re-arm + skip everything; 403 → really dead → solve below.
    if (!jar && warmFresh && !force) {
      const raw = cookies.rawFor(entry.parsed);
      if (raw) {
        const ageMin = Math.round(raw.ageMs / 60000);
        say(`${tag} warm ${Math.round((Date.now() - st.at) / 60000)} min ago, jar record ${ageMin} min old (TTL hit) — probing whether the clearance is still ALIVE (one page GET, free) …`);
        const v = await run(path.join(ROOT, 'tools', 'boot-warm.js'), ['--proxy', entry.raw, '--verify-only'], tag, 60000);
        if (v.code === 0) {
          await withJar(() => cookies.reArm(entry.parsed, REVIVE_TTL_MS));
          say(`${tag} REVIVED — clearance still alive after ${ageMin} min (page 200); re-armed for ${Math.round(REVIVE_TTL_MS / 60000)} min. No solve, no replay. Bots may dial.`);
          results.push({ ...entry, verdict: 'revived', exitIp: raw.exitIp || st.exitIp || null, revived: true });
          return;
        }
        say(`${tag} clearance is dead (page ${v.code === 3 ? '403 challenge' : 'no 200'}) — a fresh NSL solve is needed`);
      }
    }
    if (solveOff) {
      say(`${tag} NO fresh cf_clearance and solving is OFF — this exit will dial cold`);
      results.push({ ...entry, verdict: 'no-cookie' });
      return;
    }
    if (!solvable(entry.parsed)) {
      say(`${tag} NO fresh cf_clearance and the line is a bare host:port (no scheme — NSL cannot be handed a guess). Give it a scheme (socks5://… or http://…) or warm it manually: node tools/warm.js --proxy <i>`);
      results.push({ ...entry, verdict: 'no-cookie' });
      return;
    }
    const p = entry.parsed;
    // ---- v4.2.2 exit-CLASS gate: know the exit BEFORE paying NSL. The
    // 2026-12-26 09:39/09:55 A/B (same code, same server, same minute):
    // BUSINESS-CARRIER exit → join silently dropped + IP blocklisted;
    // clean residential exit → "alive" 315ms after the join. Class is the
    // wall; don't spend $0.001 + a burn on a class that cannot join.
    const geo = await exitGeoVia(p);
    if (geo) {
      say(`${tag} exit ${geo.query} — ${String(geo.isp || '?').slice(0, 40)} · ${classVerdict(geo)}`);
      if (!classOff && classBad(geo)) {
        say(`${tag} CLASS GATE: solve + warm SKIPPED (no NSL money spent — the join from this class gets silently dropped, then the IP is blocklisted). This is NOT a pool cap: bots still dial this line; drop it from proxies.txt or wait out the sticky rotation if you want clean joins. (--class-off disables the gate)`);
        results.push({ ...entry, verdict: 'class-rejected', exitIp: geo.query });
        return;
      }
    } else {
      say(`${tag} exit IP: unknown (ip-api silent through the tunnel — continuing, no class verdict)`);
    }
    const httpUrl = solveUrlOf(p);
    const sessFile = path.join(ROOT, 'tools', `.nsl-sess-${String(idx).padStart(3, '0')}.json`);
    say(`${tag} solving cf_clearance through ${httpUrl.replace(/\/\/.*@/, '//<creds>@')} (NSL, up to 130s, $0.001 on success) …`);
    const solve = await run(path.join(ROOT, 'scripts', 'nsl-solve.mjs'), [httpUrl, '--out', sessFile], tag, 150000);
    if (solve.code !== 0 || !/cf_clearance/.test(solve.out)) {
      say(`${tag} solve FAILED (not charged) — exit dials cold this boot`);
      results.push({ ...entry, verdict: 'solve-failed' });
      return;
    }
    const ip = geo ? geo.query : null;
    say(`${tag} exit IP: ${ip || 'unknown (wiring without it)'}`);
    // v4.4.3: expSeconds from the line's own -time-NNNN (minutes), not a flat
    // 280 — the user's pool is time-1440 (24h sticky). cf_clearance itself is
    // short-lived and the 45-min boot re-warm window renews it, so this only
    // needs to cover ONE session; capped at 30 min = the jar's own TTL.
    const tm = /-time-(\d+)/.exec(String(entry.username || entry.raw || ''));
    const expS = tm ? Math.min(parseInt(tm[1], 10) * 60, 30 * 60) : 280;
    // serialize the jar write — parallel lanes must not interleave
    // cookies.json read-modify-write cycles
    const wire = await withJar(() => run(path.join(ROOT, 'scripts', 'nsl-wire.mjs'), [entry.raw, ip || 'unknown', String(expS), '--session', sessFile], tag, 30000));
    if (wire.code !== 0) {
      say(`${tag} WIRE failed — exit dials cold this boot (session kept at ${path.basename(sessFile)} for a manual wire)`);
      results.push({ ...entry, verdict: 'solve-failed' });
      return;
    }
    try { fs.unlinkSync(sessFile); } catch { /* best effort — it only holds this exit's clearance */ }
    results.push({ ...entry, verdict: 'solved', exitIp: ip });
    remainingSolves = Math.max(0, remainingSolves - 1);
    // random human-ish gap before this LANE's next solve (not after the last one)
    if (remainingSolves > 0) {
      const gap = randInt(SOLVE_GAP);
      say(`${tag} solved — lane waits ${gap}ms (random pacing; ~${remainingSolves} solve(s) left in the pool)`);
      await sleep(gap);
    }
  }
  async function solveLane() {
    while (true) {
      const i = solveCursor++;
      if (i >= chosen.length) return;
      await processExit(chosen[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(solveConc, chosen.length) }, () => solveLane()));

  // ---- phase 2: boot-warm replay, parallel lanes (v4.3.1: default from
  // config warmAtOnce, was a hardcoded 3; --lean drops the JS/CSS asset
  // fetches) -------------------------------------------------------------
  const toWarm = results.filter((r) => r.verdict === 'jar' || r.verdict === 'solved');
  let cursor = 0;
  async function warmOne(r) {
    // v4.2.1: random start offset per replay — 3 lanes no longer fire their
    // page GETs in the same millisecond window
    const jitter = randInt(WARM_JITTER);
    if (jitter) { await sleep(jitter); }
    const tag = shortKey(r.key);
    say(`${tag} boot-warm through the exit (${lean ? 'LEAN: page + servers + RTDB, no JS/CSS assets, ~40KB' : 'page + assets + servers + RTDB, ~150KB'}) …`);
    const w = await run(path.join(ROOT, 'tools', 'boot-warm.js'), lean ? ['--proxy', r.raw, '--lean'] : ['--proxy', r.raw], tag, 240000);
    const degraded = /DEGRADED|NEVER CLEARED/.test(w.out);
    const ok = w.code === 0;
    say(`${tag} boot-warm ${ok ? (degraded ? 'DEGRADED (page challenged; servers+RTDB still replayed)' : 'OK — exit is warm, bots may dial') : 'FAILED'}`);
    r.verdict = ok ? (degraded ? 'degraded' : 'warm') : 'warm-failed';
    return ok;
  }
  async function batch() {
    while (cursor < toWarm.length) {
      const r = toWarm[cursor++];
      await warmOne(r);
    }
  }
  const lanes = Math.min(atOnce, toWarm.length);
  if (toWarm.length) await Promise.all(Array.from({ length: lanes }, () => batch()));

  // ---- persist + report ------------------------------------------------------
  for (const r of results) {
    if (r.verdict === 'warm' || r.verdict === 'degraded') {
      state[r.key] = { at: Date.now(), ok: r.verdict !== 'degraded', exitIp: r.exitIp || null };
    } else if (r.verdict === 'skipped-fresh') {
      // keep the ORIGINAL warm stamp — a plain skip verified nothing (v4.3.0)
      if (state[r.key] && r.warmAt) state[r.key].at = r.warmAt;
    } else if (r.verdict === 'revived') {
      // the exit just served a CF-cleared page: the warm window honestly
      // extends from NOW
      state[r.key] = { at: Date.now(), ok: true, exitIp: r.exitIp || null };
    } else {
      delete state[r.key];
    }
  }
  saveState(state);

  // ---- v4.3.0: sync the verdicts into exits.json ---------------------------
  // The hub's registry and `node server.js exits` used to disagree with this
  // tool ("0 warm · 6 cold" right after 5 exits were warmed) because the warm
  // marks lived only in tools/.auto-warm.json. A boot-warm OK (page 200 +
  // assets + servers + RTDB through the exit) is the same proof of a working
  // exit a >10 s bot life is, so mark it `pass` — warm-first scheduling and
  // the hub banner then reflect reality on the next boot.
  try {
    const reg = new ExitRegistry({ exitsFile: path.join(ROOT, 'exits.json') }, () => {});
    reg.ensure(pool.map((e) => e.parsed));
    let synced = 0;
    for (const r of results) {
      if (r.verdict === 'warm') { reg.record(r.key, 'pass', `auto-warm: boot-warm OK (${r.exitIp || 'exit ?'})`); synced++; }
      // v4.4.3b: a DEGRADED warm (page 403 with the cookie) must NOT be
      // marked warm — the 2026-12-29 01:24 spiral put B0/B1 on the degraded
      // exit repeatedly (LRU warm-first handed it out like any good exit)
      // and every session on it was silent-killed ~15s in or limbo-held.
      // One 'silent' strike = registry state 'degraded' = LAST pick priority
      // (still dialable when nothing else is free; a real >10s bot life
      // clears the strike and re-warms it).
      else if (r.verdict === 'degraded') { reg.record(r.key, 'silent', 'auto-warm: degraded (page challenged; servers+RTDB replayed) — deprioritized'); synced++; }
      else if (r.verdict === 'skipped-fresh') {
        // v4.4.3b: a skip is NOT a verification — it must not clear a
        // degraded strike (a9jmbxan9c kept getting handed out this way at
        // 01:31/02:03). Only a real boot-warm OK, a page-200 revive, or a
        // >10s bot life re-warms a degraded exit.
        const cur = reg.rec(r.key);
        if (!cur || cur.state !== 'degraded') { reg.record(r.key, 'pass', 'auto-warm skip: warm <45 min, clearance fresh'); synced++; }
      }
      else if (r.verdict === 'revived') { reg.record(r.key, 'pass', 'auto-warm revive: clearance verified alive (page 200)'); synced++; }
    }
    if (synced) { reg.flush(); console.log(`[auto-warm] exits.json synced — ${synced} exit(s) marked warm (the hub banner + warm-first dialing now agree with this tool)`); }
  } catch (e) { console.log(`[auto-warm] (exits.json sync skipped: ${e.message})`); }

  const tally = {};
  for (const r of results) tally[r.verdict] = (tally[r.verdict] || 0) + 1;
  console.log('');
  console.log(`[auto-warm] verdict: ${results.map((r) => `${shortKey(r.key)}=${r.verdict}`).join(' · ')}`);
  console.log(`[auto-warm] tally: ${Object.entries(tally).map(([k, v]) => `${v} ${k}`).join(' · ')} — done in ${((Date.now() - t0) / 1000).toFixed(0)}s`);
  const failed = results.some((r) => r.verdict === 'no-cookie' || r.verdict === 'solve-failed' || r.verdict === 'warm-failed');
  const rejected = results.filter((r) => r.verdict === 'class-rejected');
  if (rejected.length) {
    console.log(`[auto-warm] ${rejected.length} exit(s) class-rejected (business/hosting/proxy-flagged — joins from that class get dropped). Replace their proxies.txt lines or wait for the sticky rotation. The bot pool itself is unchanged.`);
  }
  if (failed) {
    console.log('[auto-warm] at least one exit is NOT warm — bots on it will likely ghost after 7c. Re-run: node tools/auto-warm.js --force');
    process.exit(1);
  }
  process.exit(0);
}

main().catch((e) => { console.error(`[auto-warm] error: ${e.message}`); process.exit(1); });
