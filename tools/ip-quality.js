#!/usr/bin/env node
'use strict';
/*
 * tools/ip-quality.js — v3.4.6: what does the game server actually SEE
 * when your bots exit through your proxy list?
 *
 * The 2026-12-21 verdict: the remaining wall is IP CLASS, not geo/TLS/timing.
 *   - home (residential) IP  → bot SPAWNED, leaderboard, 10s+ alive
 *   - 45.38.107.97   EGIHosting / Heart Internet (hosting)  → ghosted after 7c
 *   - 104.164.49.38  EGIHosting AS18779 (datacenter)        → ghosted after 7c
 *   - 104.239.107.47 Web2Objects / Fastplanet (proxy host)   → ghosted after 7c
 *   - 64.137.10.153  Datacamp Limited AS212238 (CDN77 — sold as "German ISP") → ghosted after 7c
 *   - 145.79.185.132 1&1 Versatel (German BUSINESS isp, static) → failed too
 *
 * "ISP proxies" from resellers are frequently datacenter ranges with an ISP
 * name in the whois. This tool prints what each exit really is so you can
 * check BEFORE paying / BEFORE burning another test run on it.
 *
 * THREE modes:
 *
 *   node tools/ip-quality.js                    # DIRECT: proxies.txt + config.json
 *   node tools/ip-quality.js 1.2.3.4 5.6.7.8    # DIRECT: specific IPs
 *
 *     Looks the ENTRY host up directly (no tunnel). Correct for classic
 *     one-IP-per-line providers.
 *
 *   node tools/ip-quality.js --game 213-245-254-51-ip.gota.io:1503
 *                                               # GAME-PORT pre-flight: can each
 *                                               # entry even REACH the game?
 *
 *     The 2026-12-22 discovery: gateways can restrict DESTINATION PORTS to
 *     web ports (80/443/8080 granted; 22, 1503 — and every gota game port
 *     1501-1508 — killed, curl:97 "connection to proxy closed"). A perfect
 *     residential exit (VNPT) behind a port-filtering gateway is useless
 *     for the game. Run this BEFORE burning test runs on a new provider.
 *
 *   node tools/ip-quality.js --through [N]      # THROUGH the tunnel
 *   node tools/ip-quality.js --through "socks5://user:pass@host:port" ...
 *
 * Rows are tagged with the sticky-session word (sid) when the line has one,
 * so a 9-line same-gateway pool stays readable line-by-line.
 *
 * v4.2.2: this module now also EXPORTS its classifier (classifyGeo) and only
 * runs its CLI when invoked directly — tools/auto-warm.js requires it to gate
 * NSL spends on exit-IP class (the 2026-12-26 09:39/09:55 A/B: a BUSINESS
 * CARRIER exit's join is silently dropped + the IP blocklisted, a clean
 * residential exit joined in 315ms — same code, same server, same minute).
 *
 *     GATEWAY providers (one host, one PORT per exit — the 2026-12-22
 *     provider is exactly this shape) are the blind spot of DIRECT mode: the
 *     gateway host is datacenter by design (Softoria LLC AS401645 for
 *     74.81.81.81) while each PORT may exit a different residential IP.
 *     --through dials THROUGH each proxy entry and asks ip-api.com what the
 *     EXIT looks like. That is the verdict that matters. Uses the system
 *     curl (Windows 10+ ships one); auto protocol tries socks5h then http.
 *     ip-api free tier: 45 req/min → entries are spaced 1.6s apart, capped 20.
 *
 * Verdicts are heuristic (isp/org/as text from ip-api.com free tier):
 *   HOSTING?    isp/org matches host/cloud/cdn/colo/server/vps/datacenter/…
 *   BUSINESS?   known business-carrier keywords (versatel, level3, cogent…)
 *   RESIDENTIAL? none of the above — the only class that passed so far
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');

/* Self-contained on purpose (runs anywhere, even without node_modules):
 * mirror of lib/manager.js parseProxy — keep in sync if formats evolve there.
 * Accepts "host:port", "user:pass@host:port", "host:port:user:pass",
 * "socks5://user:pass@host:port", "http://host:port", … */
function parseProxy(entry) {
  const raw = String(entry || '').trim();
  if (!raw) return null;
  let protocol = 'auto';
  let rest = raw;
  const m = /^([a-z0-9]+):\/\/(.*)$/i.exec(raw);
  if (m) { protocol = m[1].toLowerCase(); rest = m[2]; }
  let auth = null;
  const at = rest.lastIndexOf('@');
  if (at >= 0) { auth = rest.slice(0, at); rest = rest.slice(at + 1); }
  let username, password;
  if (auth) {
    const c = auth.indexOf(':');
    username = c >= 0 ? auth.slice(0, c) : auth;
    password = c >= 0 ? auth.slice(c + 1) : null;
  }
  const parts = rest.split(':');
  let host, port;
  if (parts.length === 4) { host = parts[0]; port = parts[1]; username = username || parts[2]; password = password ?? parts[3]; }
  else { host = parts[0]; port = parts[1]; }
  if (!host || !port || !/^\d+$/.test(String(port))) return null;
  return { host, port: parseInt(port, 10), username: username || null, password: password || null, protocol };
}

function loadProxyFile(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return null; }
  const proxies = [];
  for (let raw of text.split(/\r?\n/)) {
    raw = raw.trim();
    if (!raw || raw.startsWith('#') || raw.startsWith('//')) continue;
    const p = parseProxy(raw);
    if (p && p.host && p.port) proxies.push(p);
  }
  return { proxies };
}

const HOSTING_RX = /host|cloud|cdn|colo|datacent|data cent|server|vps|dedicated|scal|datacamp|ovh|hetzner|leaseweb|digitalocean|linode|vultr|amazon|azure|google|oracle|contabo|psychz|egihosting|colocrossing|web2objects|ipxo|frantech|buyvm|zscaler|path net|gcore|softoria/i;
const BUSINESS_RX = /versatel|level3|cogent|gtt|telia|zte?le|business|enterprise|backbone|ix |internet exchange|transit/i;

const GEO_FIELDS = 'query,country,countryCode,city,timezone,isp,org,as,mobile,proxy,hosting';
const GEO_URL = `http://ip-api.com/json/?fields=${GEO_FIELDS}`;

function fetchGeo(ip) {
  return new Promise((resolve) => {
    const req = http.get(
      { host: 'ip-api.com', path: `/json/${ip}?fields=${GEO_FIELDS}`, timeout: 9000 },
      (res) => {
        let body = '';
        res.on('data', (c) => { body += c; });
        res.on('end', () => {
          try { resolve(JSON.parse(body)); } catch { resolve({ query: ip, status: 'parse-error' }); }
        });
      }
    );
    req.on('error', () => resolve({ query: ip, status: 'network-error' }));
    req.on('timeout', () => { req.destroy(); resolve({ query: ip, status: 'timeout' }); });
  });
}

// one ip-api lookup THROUGH a proxy entry (exit-IP view). Uses the system
// curl so we don't reinvent a SOCKS client; --proxy-user keeps creds off the
// proxy URL. protocol 'auto' → try socks5h, then http.
function fetchGeoThrough(p) {
  const kinds = p.protocol === 'auto' ? ['socks5h', 'http']
    : [p.protocol === 'socks5' || p.protocol === 'socks4' ? `${p.protocol}h` : p.protocol];
  const tryOnce = (kind) => new Promise((resolve) => {
    const args = ['-s', '-S', '--max-time', '20', '--proxy', `${kind}://${p.host}:${p.port}`, GEO_URL];
    if (p.username) args.splice(2, 0, '--proxy-user', `${p.username}:${p.password || ''}`);
    let out = '';
    let r = null;
    try {
      r = spawnSync('curl', args, { encoding: 'utf8', timeout: 25000 });
      out = (r.stdout || '') + (r.stderr || '');
    } catch (e) { return resolve({ status: 'spawn-failed', detail: String(e.message || e) }); }
    if (r.error) return resolve({ status: 'curl-missing', detail: String(r.error.message || r.error) });
    const i = out.indexOf('{');
    if (i < 0) return resolve({ status: 'proxy-failed', detail: (out || 'empty reply').slice(0, 90) });
    try { return resolve(JSON.parse(out.slice(i))); } catch { return resolve({ status: 'parse-error', detail: out.slice(0, 90) }); }
  });
  return (async () => {
    for (let k = 0; k < kinds.length; k++) {
      const g = await tryOnce(kinds[k]);
      if (g && g.status === 'success') return g;
      if (k === kinds.length - 1) return g; // last kind → surface the failure
    }
  })();
}

function verdict(g) {
  if (g.status && g.status !== 'success') return 'lookup failed';
  if (g.proxy === true) return 'PROXY FLAGGED by ip-api — already in a proxy feed; gota will likely see the same';
  if (g.hosting === true) return 'HOSTING/DATACENTER — this class got GHOSTED after 7c on 2026-12-21';
  if (g.mobile === true) return 'MOBILE/CARRIER — the class your hotspot test showed joins most servers';
  const blob = `${g.isp || ''} ${g.org || ''} ${g.as || ''}`;
  if (HOSTING_RX.test(blob)) return 'HOSTING/DATACENTER (name match) — this class got GHOSTED after 7c on 2026-12-21';
  if (BUSINESS_RX.test(blob)) return 'BUSINESS CARRIER — the one tested (Versatel) failed as well';
  return 'no proxy/hosting flag — plausible residential (the only class that spawned a bot so far)';
}

// bad for a gota join? (proxy/hosting/business classes — the 2026-12-26 A/B verdict).
// 'mobile' and unflagged residential are the classes that pass.
function classBad(g) {
  if (!g || (g.status && g.status !== 'success')) return false; // unknown → do not gate
  if (g.proxy === true || g.hosting === true) return true;
  const blob = `${g.isp || ''} ${g.org || ''} ${g.as || ''}`;
  return HOSTING_RX.test(blob) || BUSINESS_RX.test(blob);
}

// sticky-session word of a proxy line ("…-session-<word>-time-120:pw@host") —
// the label that makes a same-gateway pool row identifiable
function sidOfProxy(p) {
  const m = /-session-([^-]+?)(?:-time-\d+)?[:@]/.exec(String((p && (p.username || p.user)) || '') + ':');
  return m ? m[1] : null;
}

function printRow(g, tag) {
  if (g.status && g.status !== 'success') {
    console.log(`  ${String(g.query || '—').padEnd(16)} lookup failed (${g.status}${g.detail ? `: ${g.detail}` : ''})`);
    return false;
  }
  const flags = [g.proxy ? 'proxy' : '', g.hosting ? 'hosting' : '', g.mobile ? 'mobile' : ''].filter(Boolean).join(',');
  console.log(`  ${String(g.query).padEnd(16)} ${String(g.countryCode || '?').padEnd(3)} ${String(g.city || '').padEnd(18)} ${String(g.isp || '').slice(0, 34).padEnd(34)} ${String(g.as || '').slice(0, 28).padEnd(28)} ${flags ? `[${flags}] ` : ''}${tag ? `[${tag}] ` : ''}→ ${verdict(g)}`);
  return true;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function proxiesFromTxt() {
  const txt = path.join(ROOT, 'proxies.txt');
  if (!fs.existsSync(txt)) return [];
  const loaded = loadProxyFile(txt);
  return loaded ? loaded.proxies : [];
}

function configMains() {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
    return (cfg.proxies || []).map(parseProxy).filter(Boolean);
  } catch { return []; }
}

// --game target: "213-245-254-51-ip.gota.io:1503" / "wss://…:1503" / "host:1503".
// The 2026-12-22 trap: gateways that restrict DESTINATION PORTS to web ports
// (80/443/8080 ok; 22, 1503 killed — gota game servers live on 1501-1508).
// A proxy can have a perfect residential exit and still be useless for the
// game — this probe answers "can the exit reach the game port at all".
function parseGameTarget(v) {
  const s = String(v || '').trim().replace(/^(wss?|https?):\/\//i, '').replace(/\/.*$/, '');
  const i = s.lastIndexOf(':');
  if (i < 0) return null;
  const host = s.slice(0, i); const port = s.slice(i + 1);
  if (!host || !/^\d+$/.test(port)) return null;
  return { host, port: parseInt(port, 10) };
}

// dial THROUGH p and try to CONNECT to game.host:game.port (TLS ClientHello
// optional — we only judge the proxy's CONNECT verdict from curl -v)
async function probeGameThrough(p, game) {
  const kinds = p.protocol === 'auto' ? ['socks5h', 'http']
    : [p.protocol === 'socks5' || p.protocol === 'socks4' ? `${p.protocol}h` : p.protocol];
  const tryOnce = (kind) => new Promise((resolve) => {
    const args = ['-s', '-S', '-v', '-k', '--max-time', '8', '--proxy', `${kind}://${p.host}:${p.port}`, `https://${game.host}:${game.port}/`];
    if (p.username) args.splice(2, 0, '--proxy-user', `${p.username}:${p.password || ''}`);
    let r = null; let out = '';
    try {
      r = spawnSync('curl', args, { encoding: 'utf8', timeout: 11000 });
      out = (r.stdout || '') + (r.stderr || '');
    } catch (e) { return resolve({ status: 'spawn-failed', detail: String(e.message || e) }); }
    if (r.error) return resolve({ status: 'curl-missing', detail: String(r.error.message || r.error) });
    if (/request granted|Connection established/i.test(out)) return resolve({ status: 'granted' });
    if (/connection to proxy closed/i.test(out)) return resolve({ status: 'BLOCKED', detail: 'proxy closed the CONNECT (destination-port policy?)' });
    if (/from proxy after CONNECT/i.test(out)) return resolve({ status: 'BLOCKED', detail: (out.match(/Received HTTP code \d+ from proxy after CONNECT/) || [])[0] || 'proxy refused CONNECT' });
    const m = out.match(/curl: \((\d+)\)([^\r\n]*)/);
    if (m && m[1] === '28') return resolve({ status: 'no-answer', detail: 'timeout (CONNECT likely granted, target just never spoke plain HTTPS — normal for a wss server)' });
    if (m) return resolve({ status: 'error', detail: `curl:${m[1]} ${m[2].trim()}` });
    return resolve({ status: 'unknown', detail: out.slice(0, 80) });
  });
  for (let k = 0; k < kinds.length; k++) {
    const r = await tryOnce(kinds[k]);
    // granted/no-answer are conclusive for this kind; proxy-level blocks may
    // still succeed via the other kind (auto) — keep going only then.
    if (r.status === 'granted' || (k === kinds.length - 1)) return r;
    if (r.status !== 'BLOCKED') return r;
  }
}

async function main() {
  const argv = process.argv.slice(2);
  const through = argv.includes('--through');
  const gameIdx = argv.findIndex((a) => a === '--game' || a.startsWith('--game='));
  let game = null;
  if (gameIdx >= 0) {
    const val = argv[gameIdx].includes('=') ? argv[gameIdx].split('=').slice(1).join('=') : argv[gameIdx + 1];
    game = parseGameTarget(val);
    if (!game) { console.log('--game needs a target: host:port or wss://host:port (e.g. --game 213-245-254-51-ip.gota.io:1503)'); process.exitCode = 1; return; }
  }
  const args = argv.filter((a, i) => !a.startsWith('--') && (gameIdx < 0 || i !== gameIdx + 1)); // v4.2.2 fix: with no --game, gameIdx+1 == 0 and the FIRST positional IP was silently dropped

  if (game) {
    // ---- GAME-PORT mode: can each exit even REACH the game? ----
    let entries = [];
    if (args.length) entries = args.map(parseProxy).filter(Boolean);
    else entries = [...configMains(), ...proxiesFromTxt()];
    if (!entries.length) { console.log('no proxy entries (pass "protocol://user:pass@host:port" args, or fill proxies.txt)'); return; }
    if (entries.length > 20) { console.log(`${entries.length} entries — capping at 20`); entries = entries.slice(0, 20); }
    console.log(`probing ${game.host}:${game.port} THROUGH ${entries.length} proxy entr${entries.length === 1 ? 'y' : 'ies'}`);
    console.log('(a perfect residential exit is useless if the gateway blocks the destination port)\n');
    let blocked = 0;
    for (let i = 0; i < entries.length; i++) {
      const p = entries[i];
      const r = await probeGameThrough(p, game);
      const sid = sidOfProxy(p);
      const tag = `${p.host}:${p.port}${sid ? ` sid:${sid}` : ''}`;
      if (r.status === 'granted') console.log(`  ${tag.padEnd(22)} GRANTED   — tunnel to ${game.host}:${game.port} established`);
      else if (r.status === 'BLOCKED') { blocked++; console.log(`  ${tag.padEnd(22)} BLOCKED   — ${r.detail}`); }
      else if (r.status === 'no-answer') console.log(`  ${tag.padEnd(22)} no-answer — ${r.detail}`);
      else { blocked++; console.log(`  ${tag.padEnd(22)} ${r.status}  — ${r.detail || ''}`); }
      if (i < entries.length - 1) await sleep(600);
    }
    console.log(`\n${blocked ? `${blocked}/${entries.length} CANNOT reach ${game.host}:${game.port} — game servers live on non-web ports;` : 'all entries can reach the game port.'}`);
    if (blocked) console.log('ask the provider for a plan/gateway with NON-WEB destination ports, or pick another provider.');
    if (blocked) process.exitCode = 1;
    return;
  }

  if (!through) {
    // ---- DIRECT mode (unchanged behavior) ----
    let ips = [];
    if (args.length) ips = args;
    else {
      for (const p of configMains()) ips.push(p.host);
      for (const p of proxiesFromTxt()) ips.push(p.host);
    }
    ips = [...new Set(ips)].filter((ip) => /\d+\.\d+\.\d+\.\d+/.test(ip));
    if (!ips.length) { console.log('no IPs to check (pass IPs as args, or fill proxies.txt / config.json)'); return; }
    if (ips.length > 40) { console.log(`${ips.length} unique IPs — ip-api free tier allows 45 req/min; checking the first 40`); ips = ips.slice(0, 40); }
    console.log(`checking ${ips.length} IP(s) directly — today's evidence says only residential-class exits survive\n`);
    let bad = 0;
    for (const ip of ips) {
      const ok = printRow(await fetchGeo(ip));
      if (!ok) bad++;
    }
    footer(bad);
    return;
  }

  // ---- THROUGH mode: judge the EXIT, not the gateway ----
  let entries = [];
  if (args.length) entries = args.map(parseProxy).filter(Boolean);
  else entries = [...configMains(), ...proxiesFromTxt()];
  if (!entries.length) { console.log('no proxy entries (pass "protocol://user:pass@host:port" args, or fill proxies.txt)'); return; }
  if (entries.length > 20) { console.log(`${entries.length} entries — capping at 20 (ip-api 45 req/min; each entry is a real tunnel dial)`); entries = entries.slice(0, 20); }
  console.log(`dialing THROUGH ${entries.length} proxy entries — what matters is the EXIT ip/asn, never the gateway host\n`);
  let bad = 0;
  for (let i = 0; i < entries.length; i++) {
    const p = entries[i];
    const sid = sidOfProxy(p);
    const tag = `${p.host}:${p.port}${sid ? ` sid:${sid}` : ''}${p.username ? ' auth' : ''}`;
    const ok = printRow(await fetchGeoThrough(p), tag);
    if (!ok) bad++;
    if (i < entries.length - 1) await sleep(1600);
  }
  footer(bad);
}

function footer(bad) {
  console.log('\nRemember: the bot completed the FULL crypto handshake (7c received) on every one of these');
  console.log('classes and still got ghosted — IP class is the last wall, the crypto is already past it.');
  console.log('Gateway providers: judge EXITS (--through), the gateway host ASN is meaningless.');
  if (bad) process.exitCode = 1;
}

module.exports = { verdict, classifyGeo: verdict, classBad, sidOfProxy, HOSTING_RX, BUSINESS_RX, fetchGeoThrough };

if (require.main === module) main();
