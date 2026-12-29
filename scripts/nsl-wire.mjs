#!/usr/bin/env node
/*
 * nsl-wire.mjs — wire the fresh NSL solve into the repo's cookie jar.
 *
 * usage:  node nsl-wire.mjs "<bot socks5 proxy line>" <exitIp> [expSeconds]
 *   e.g.  node nsl-wire.mjs "socks5://gtp1b133687-...-session-bot1-time-120:8a6255b8@rst.geekproxy.net:1080" 88.130.148.111 280
 *
 * Reads nsl-session.json (written by nsl-solve.mjs, same folder) and records
 * { cookie: cf_clearance, ua: the solver's exact UA, exitIp } under the bot
 * proxy's jar key. lib/bot.js replays that Cookie+UA pair on the game WS
 * upgrade and matches the TLS ClientHello to the UA family.
 * v4.3.1: --session <file> (or NSL_SESSION env) overrides the default
 * nsl-session.json — auto-warm solves many exits in parallel, each into its
 * own file, so parallel wires must read their own session.
 * Portable: finds the repo whether this sits in <kit>/scripts or <repo>/tools.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const KIT_REPO = path.join(HERE, '..', 'repo');
const REPO = fs.existsSync(path.join(KIT_REPO, 'package.json')) ? KIT_REPO : path.join(HERE, '..');
// v4.3.1: --session <file> / NSL_SESSION env override (parallel-safe wiring)
const argv = process.argv.slice(2);
const sessFlag = argv.indexOf('--session');
const SESSION_FILE = sessFlag >= 0
  ? path.resolve(argv[sessFlag + 1] || 'nsl-session.json')
  : (process.env.NSL_SESSION ? path.resolve(process.env.NSL_SESSION) : path.join(HERE, 'nsl-session.json'));
const rest = argv.filter((_, i) => i !== sessFlag && i !== sessFlag + 1);

const botProxyUrl = rest[0];
const exitIp = rest[1] || null;
const expS = parseInt(rest[2] || '280', 10);

if (!botProxyUrl || !exitIp) {
  console.log('usage: node nsl-wire.mjs "<bot socks5 proxy line>" <exitIp> [expSeconds] [--session <file>]');
  console.log('  <exitIp> — the sticky exit IP you verified with ipinfo through this same sid');
  process.exit(1);
}
if (!fs.existsSync(SESSION_FILE)) {
  console.log(`[wire] no ${SESSION_FILE} — run nsl-solve.mjs first`);
  process.exit(1);
}
const j = JSON.parse(fs.readFileSync(SESSION_FILE, 'utf8'));
if (!j.success || !j.cookies || !j.cookies.cf_clearance || !j.user_agent) {
  console.log('[wire] the saved solve is not usable (no cf_clearance/user_agent) — re-solve');
  process.exit(1);
}

const req = createRequire(path.join(REPO, 'package.json'));
const { parseProxy } = req('./lib/manager.js');
const cookies = req('./lib/cookies.js');

const proxy = parseProxy(botProxyUrl);
if (!proxy) { console.log(`[wire] could not parse the bot proxy line: ${botProxyUrl}`); process.exit(1); }

const r = cookies.record(proxy, {
  cookie: 'cf_clearance=' + j.cookies.cf_clearance,
  ua: j.user_agent,
  exitIp,
  expMs: expS * 1000,
});
console.log(`[wire] recorded under key ${r.key} (saved=${r.saved})`);
console.log(`[wire] ua     : ${j.user_agent}`);
console.log(`[wire] cookie : cf_clearance=${j.cookies.cf_clearance.slice(0, 40)}… (${j.cookies.cf_clearance.length} chars)`);
console.log(`[wire] exitIp : ${exitIp}   exp: ${expS}s`);
// v4.4.3: NO whole-jar dump — it flooded the console (150+ lines per exit in a
// 20-exit pool). One summary line instead; `node server.js cookies` prints the jar.
const all = cookies.view();
const fresh = all.filter((v) => v.fresh).length;
console.log(`[wire] jar: ${all.length} record(s), ${fresh} fresh — full report: node server.js cookies`);
