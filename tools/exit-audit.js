#!/usr/bin/env node
'use strict';
/*
 * tools/exit-audit.js — v1 (2026-12-23): the full exit audit, one command.
 *
 * Answers, per proxy entry (or --direct), the four questions the ghost-after-
 * 7c investigation actually needs:
 *
 *   1. IDENTITY  — what IP/ASN/class does the game server see? (SOCKS5h
 *                  tunnel -> ip-api.com, incl. the proxy/hosting/mobile flags)
 *   2. REPUTE    — is the exit in the public proxy/VPN databases?
 *                  (proxycheck.io type+risk, scamalytics.com fraud score)
 *   3. GEOMETRY  — how much latency does the CHAIN add to the game server?
 *                  (N SOCKS5 CONNECT samples to the game host:port vs a
 *                  direct baseline; the detour a real player never has)
 *   4. FLOW      --soak N: does data KEEP FLOWING through this exact tunnel
 *                  for N seconds to a NEUTRAL wss echo (no game exposure)?
 *                  Inter-frame gaps > 2s are printed. Rules the gateway's
 *                  network in or out as a stall suspect.
 *   + --rot N    — do N identity lookups spaced 3s apart: does the exit PIN
 *                  per port, or rotate per connection? (Rotation breaks the
 *                  identity<->IP consistency the server can cluster on.)
 *
 * Zero npm dependencies for 1-3; the --soak mode needs the repo's `ws`
 * (already installed for the bot). The SOCKS5 client is stdlib, so unlike
 * ip-quality.js it does NOT need the system curl. user:pass auth supported;
 * credentials are never printed (only host:port + "auth").
 *
 * Usage (drop into the repo root or tools/, then from the repo dir):
 *   node tools/exit-audit.js --through socks5://user:pass@rst.geekproxy.net:1080
 *   node tools/exit-audit.js --through socks5://user:pass@rst.geekproxy.net:1080 --game 213-245-254-51-ip.gota.io:1503 --rot 3 --soak 60
 *   node tools/exit-audit.js --direct --game 213-245-254-51-ip.gota.io:1503   # baseline
 *   node tools/exit-audit.js --all --game 213-245-254-51-ip.gota.io:1503      # every proxies.txt entry
 * Any parseProxy format works for --through (protocol://u:p@h:p, u:p@h:p, h:p:u:p, bare h:p).
 *
 * Reading the output:
 *   - proxy:"yes" / hosting:"yes" / type:"VPN|SOCKS|Business" / fraud>25 ->
 *     the exit is publicly flagged; that class was proven to ghost after 7c.
 *   - chain CONNECT >> direct CONNECT -> every server-side request/response
 *     (7A->7B, 47->e5) is inflated by the detour; the server can measure
 *     this without trusting anything we report in e5.
 *   - soak max-gap > 2s or the tunnel dies mid-soak -> the GATEWAY network
 *     itself stalls long-lived streams; the game server may be innocent.
 *   - --rot shows >1 exit IP -> the "one port = one exit" assumption is
 *     wrong for this provider and identity<->IP consistency is broken.
 */

const net = require('net');
const tls = require('tls');
const fs = require('fs');
const path = require('path');

const UA_BROWSER = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// ---------------- proxy parsing (mirrors lib/manager.js) ----------------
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
  try { text = fs.readFileSync(file, 'utf8'); } catch { return []; }
  const out = [];
  for (let raw of text.split(/\r?\n/)) {
    raw = raw.trim();
    if (!raw || raw.startsWith('#') || raw.startsWith('//')) continue;
    const p = parseProxy(raw);
    if (p && p.host && p.port) out.push(p);
  }
  return out;
}

const maskProxy = (p) => `${p.host}:${p.port}${p.username ? ' (auth)' : ''}`;

// ---------------- stdlib SOCKS5 client (socks5h: gateway resolves) -------
function socksConnect(proxy, host, port, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const sock = net.connect({ host: proxy.host, port: proxy.port });
    sock.setTimeout(timeoutMs);
    const fail = (e) => { try { sock.destroy(); } catch { /* */ } reject(e); };
    sock.once('timeout', () => fail(new Error('timeout')));
    sock.once('error', (e) => fail(e));
    sock.once('connect', () => {
      const methods = proxy.username ? [0x00, 0x02] : [0x00];
      sock.write(Buffer.from([0x05, methods.length, ...methods]));
    });
    let stage = 'greet';
    const onData = (buf) => {
      if (stage === 'greet') {
        if (buf[0] !== 0x05) return fail(new Error('gateway is not SOCKS5'));
        if (buf[1] === 0xFF) return fail(new Error('no acceptable auth method — gateway wants creds or a dashboard IP-whitelist'));
        if (buf[1] === 0x02) {
          if (!proxy.username) return fail(new Error('gateway demands user:pass but none given'));
          stage = 'auth';
          const u = Buffer.from(proxy.username, 'utf8');
          const p = Buffer.from(proxy.password || '', 'utf8');
          sock.write(Buffer.concat([Buffer.from([0x01, u.length]), u, Buffer.from([p.length]), p]));
        } else if (buf[1] === 0x00) { stage = 'connect'; sendConnect(); }
        else return fail(new Error(`unexpected auth method 0x${buf[1].toString(16)}`));
      } else if (stage === 'auth') {
        if (buf[1] !== 0x00) return fail(new Error('proxy auth rejected (bad user:pass?)'));
        stage = 'connect'; sendConnect();
      } else if (stage === 'connect') {
        sock.removeListener('data', onData);
        sock.setTimeout(0);
        if (buf[0] !== 0x05 || buf[1] !== 0x00) return fail(new Error(`CONNECT refused by gateway (code ${buf[1]}) — destination-port policy?`));
        resolve({ sock, ms: Date.now() - t0 });
      }
    };
    sock.on('data', onData);
    function sendConnect() {
      const h = Buffer.from(host, 'ascii');
      sock.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x03, h.length]), h, Buffer.from([(port >> 8) & 0xff, port & 0xff])]));
    }
  });
}

// plain-TCP connect timing (direct baseline)
function directConnect(host, port, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const s = net.connect({ host, port });
    s.setTimeout(timeoutMs);
    s.once('timeout', () => { s.destroy(); reject(new Error('timeout')); });
    s.once('error', (e) => { try { s.destroy(); } catch { /* */ } reject(e); });
    s.once('connect', () => { const ms = Date.now() - t0; s.destroy(); resolve(ms); });
  });
}

// ---------------- tiny HTTP(S) over a raw socket -------------------------
function httpOverSocket(sock, { host, tlsOn, requestPath, timeoutMs = 15000 }) {
  return new Promise((resolve, reject) => {
    const finish = (err, body) => { try { sock.destroy(); } catch { /* */ } err ? reject(err) : resolve(body); };
    const send = () => {
      sock.write(`GET ${requestPath} HTTP/1.1\r\nHost: ${host}\r\nUser-Agent: ${UA_BROWSER}\r\nAccept: */*\r\nConnection: close\r\n\r\n`);
    };
    if (!tlsOn) { sock.setTimeout(timeoutMs); sock.once('timeout', () => finish(new Error('http timeout'))); sock.once('error', (e) => finish(e)); send(); }
    else {
      const ts = tls.connect({ socket: sock, servername: host, rejectUnauthorized: true });
      ts.setTimeout(timeoutMs);
      ts.once('timeout', () => finish(new Error('tls timeout')));
      ts.once('error', (e) => finish(e));
      ts.once('secureConnect', () => {
        ts.on('data', () => { /* flowing */ });
        ts.write(`GET ${requestPath} HTTP/1.1\r\nHost: ${host}\r\nUser-Agent: ${UA_BROWSER}\r\nAccept: */*\r\nConnection: close\r\n\r\n`);
      });
      var body = '';
      ts.on('data', (c) => { body += c.toString('utf8'); });
      ts.on('close', () => finish(null, body));
      ts.on('end', () => finish(null, body));
      return;
    }
    var bodyPlain = '';
    sock.on('data', (c) => { bodyPlain += c.toString('utf8'); });
    sock.on('close', () => finish(null, bodyPlain));
    sock.on('end', () => finish(null, bodyPlain));
  });
}

function bodyOf(raw) { const i = raw.indexOf('\r\n\r\n'); return i < 0 ? raw : raw.slice(i + 4); }
function jsonOf(raw) { const b = bodyOf(raw); const i = b.indexOf('{'); try { return JSON.parse(i < 0 ? b : b.slice(i)); } catch { return null; } }

// ---------------- the audit steps ---------------------------------------
const HOSTING_RX = /host|cloud|cdn|colo|datacent|data cent|server|vps|dedicated|scal|datacamp|ovh|hetzner|leaseweb|digitalocean|linode|vultr|amazon|azure|google|oracle|contabo|psychz|egihosting|colocrossing|web2objects|ipxo|frantech|buyvm|zscaler|path net|gcore|softoria/i;

async function lookupIpApi(proxy, ip) {
  // through the tunnel (exit view); ip-api is plain HTTP :80
  const { sock } = await socksConnect(proxy, 'ip-api.com', 80);
  const raw = await httpOverSocket(sock, { host: 'ip-api.com', tlsOn: false, requestPath: `/json/${ip || ''}?fields=query,countryCode,city,isp,org,as,proxy,hosting,mobile` });
  return jsonOf(raw);
}
async function lookupIpApiDirect(ip) {
  const raw = await new Promise((resolve, reject) => {
    const req = require('http').get({ host: 'ip-api.com', path: `/json/${ip}?fields=query,countryCode,city,isp,org,as,proxy,hosting,mobile`, timeout: 9000, headers: { 'User-Agent': UA_BROWSER } }, (res) => {
      let b = ''; res.on('data', (c) => { b += c; }); res.on('end', () => resolve(b));
    });
    req.on('error', reject); req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
  });
  return jsonOf(raw);
}
async function lookupProxycheck(proxy, ip) {
  const { sock } = await socksConnect(proxy, 'proxycheck.io', 443);
  const raw = await httpOverSocket(sock, { host: 'proxycheck.io', tlsOn: true, requestPath: `/v2/${ip}?vpn=1&asn=1&risk=1` });
  const j = jsonOf(raw);
  return j && j[ip] ? { ...j[ip], _status: j.status } : null;
}
async function lookupScamalytics(proxy, ip) {
  const { sock } = await socksConnect(proxy, 'scamalytics.com', 443);
  const raw = await httpOverSocket(sock, { host: 'scamalytics.com', tlsOn: true, requestPath: `/ip/${ip}` });
  const b = bodyOf(raw);
  const score = (b.match(/Fraud Score:\s*(\d+)/) || [])[1];
  const risk = (b.match(/\b(Low|Medium|High|Very High)\s+Risk\b/) || [])[1];
  return { score: score != null ? parseInt(score, 10) : null, risk: risk || null };
}

function verdictLine(ipapi, pcheck, scam) {
  const bits = [];
  if (ipapi) {
    const blob = `${ipapi.isp || ''} ${ipapi.org || ''} ${ipapi.as || ''}`;
    bits.push(HOSTING_RX.test(blob) ? 'HOSTING/DC class' : (ipapi.mobile ? 'MOBILE class' : 'consumer-ISP class'));
    if (ipapi.proxy) bits.push('ip-api proxy:YES');
    if (ipapi.hosting) bits.push('ip-api hosting:YES');
  }
  if (pcheck) {
    bits.push(`proxycheck: type=${pcheck.type || '?'} proxy=${pcheck.proxy} risk=${pcheck.risk != null ? pcheck.risk : '?'}`);
  }
  if (scam) bits.push(`scamalytics: fraud=${scam.score}${scam.risk ? ` (${scam.risk})` : ''}`);
  return bits.join(' | ');
}

async function chainTiming(proxy, game, samples) {
  const times = [];
  for (let i = 0; i < samples; i++) {
    try { const { ms } = await socksConnect(proxy, game.host, game.port); times.push(ms); }
    catch (e) { times.push(null); }
    await sleep(400);
  }
  return times;
}

function statsOf(arr) {
  const v = arr.filter((x) => x != null);
  if (!v.length) return null;
  const min = Math.min(...v), max = Math.max(...v);
  const avg = Math.round(v.reduce((a, b) => a + b, 0) / v.length);
  return { min, avg, max, fails: arr.length - v.length };
}

// ---------------- neutral WSS soak (needs the repo's `ws`) ----------------
async function soak(proxy, targetUrl, seconds) {
  let WebSocket;
  try { WebSocket = require('ws'); } catch { console.log('    soak skipped: `ws` not installed in this dir (run from the repo root, or `npm i ws`)'); return null; }
  const u = new URL(targetUrl);
  const port = parseInt(u.port || (u.protocol === 'wss:' ? '443' : '80'), 10);
  const key = require('crypto').randomBytes(16).toString('base64');
  const t0 = Date.now();
  try {
    const { sock } = await socksConnect(proxy, u.hostname, port);
    const s = u.protocol === 'wss:' ? tls.connect({ socket: sock, servername: u.hostname }) : sock;
    if (s !== sock) await new Promise((res, rej) => { s.once('secureConnect', res); s.once('error', rej); });
    const ws = new WebSocket(targetUrl, { createConnection: () => s, handshakeTimeout: 15000, headers: { 'User-Agent': UA_BROWSER } });
    const res = { sent: 0, echoed: 0, maxGapMs: 0, gapsOver2s: 0, survived: false, closeCode: null, err: null };
    let lastMsg = Date.now();
    const done = new Promise((resolve) => { res._resolve = resolve; });
    ws.on('open', () => {
      res.survived = true; // at least the upgrade completed through the chain
      const iv = setInterval(() => {
        if (Date.now() - t0 > seconds * 1000) { clearInterval(iv); try { ws.close(1000); } catch { /* */ } return; }
        res.sent++; try { ws.send(`probe-${res.sent}-${Date.now()}`); } catch { /* */ }
      }, 1000); // 1s cadence: with 5s the gap metric just re-measured the send interval
    });
    ws.on('message', () => {
      const now = Date.now();
      const gap = now - lastMsg; lastMsg = now;
      res.echoed++;
      if (gap > res.maxGapMs) res.maxGapMs = gap;
      if (gap > 2000) { res.gapsOver2s++; console.log(`    soak: ${(gap / 1000).toFixed(1)}s gap between frames at +${((now - t0) / 1000).toFixed(1)}s`); }
    });
    ws.on('close', (c) => { res.closeCode = c; res._resolve(res); });
    ws.on('error', (e) => { res.err = e.message; res._resolve(res); });
    setTimeout(() => { try { ws.terminate(); } catch { /* */ } res._resolve(res); }, seconds * 1000 + 12000);
    return await done;
  } catch (e) { return { sent: 0, echoed: 0, maxGapMs: 0, gapsOver2s: 0, survived: false, closeCode: null, err: e.message }; }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------- main ---------------------------------------------------
async function main() {
  const argv = process.argv.slice(2);
  const flag = (n, d) => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d; };
  const gameRaw = flag('game', null);
  let game = null;
  if (gameRaw) {
    const s = String(gameRaw).trim().replace(/^(wss?|https?):\/\//i, '').replace(/\/.*$/, '');
    const i = s.lastIndexOf(':');
    if (i < 0) { console.log('--game needs host:port'); process.exitCode = 1; return; }
    game = { host: s.slice(0, i), port: parseInt(s.slice(i + 1), 10) };
  }
  const samples = parseInt(flag('samples', '5'), 10);
  const rotN = parseInt(flag('rot', '0'), 10);
  const soakSec = parseInt(flag('soak', '0'), 10);
  const soakTarget = flag('soak-target', 'wss://ws.postman-echo.com/raw');

  let entries = [];
  if (argv.includes('--direct')) entries = [{ direct: true }];
  else if (argv.includes('--all')) {
    const file = path.join(process.cwd(), 'proxies.txt');
    entries = loadProxyFile(file);
    if (!entries.length) { console.log(`no entries in ${file}`); return; }
    if (entries.length > 10) { console.log(`${entries.length} entries — auditing the first 10`); entries = entries.slice(0, 10); }
  } else {
    const i = argv.indexOf('--through');
    const val = i >= 0 ? argv[i + 1] : null;
    const p = val && !val.startsWith('--') ? parseProxy(val) : null;
    if (!p) { console.log('usage: --through <protocol://user:pass@host:port | host:port:u:p>  |  --direct  |  --all   [--game host:port] [--rot N] [--soak N]'); process.exitCode = 1; return; }
    entries = [p];
  }

  // direct baseline for the game host (once)
  let directBase = null;
  if (game) {
    try { const t = []; for (let i = 0; i < samples; i++) { try { t.push(await directConnect(game.host, game.port)); } catch { t.push(null); } await sleep(300); } directBase = statsOf(t); }
    catch { /* */ }
  }

  console.log(`exit-audit: ${entries.length} entr${entries.length === 1 ? 'y' : 'ies'}${game ? ` | game ${game.host}:${game.port}` : ''}${rotN ? ` | rot x${rotN}` : ''}${soakSec ? ` | soak ${soakSec}s -> ${soakTarget}` : ''}\n`);
  if (directBase) console.log(`direct TCP baseline to ${game.host}:${game.port}: min ${directBase.min}ms avg ${directBase.avg}ms max ${directBase.max}ms (your machine, no chain)\n`);

  for (const entry of entries) {
    const tag = entry.direct ? 'DIRECT (your real IP)' : maskProxy(entry);
    console.log(`─ ${tag}`);
    if (entry.direct) {
      try {
        const g = await lookupIpApiDirect('');
        if (g) console.log(`  identity: ${g.query} ${g.countryCode} ${g.city || ''} — ${g.isp} | ${g.as}\n  class: ${verdictLine(g, null, null)}`);
      } catch (e) { console.log(`  identity lookup failed: ${e.message}`); }
      if (game) console.log(`  (chain timing == the direct baseline above)`);
      if (soakSec) { const r = await soakDirect(soakTarget, soakSec); printSoak(r, soakSec); }
      console.log('');
      continue;
    }
    const proxy = entry;
    let ipapi = null, pcheck = null, scam = null, exitIp = null;
    try { ipapi = await lookupIpApi(proxy, ''); exitIp = ipapi && ipapi.query; } catch (e) { console.log(`  identity lookup through tunnel failed: ${e.message}`); }
    if (ipapi) {
      console.log(`  identity: ${ipapi.query} ${ipapi.countryCode} ${ipapi.city || ''} — ${ipapi.isp} | ${ipapi.as}`);
      try { pcheck = await lookupProxycheck(proxy, exitIp); } catch (e) { pcheck = { _err: e.message }; }
      try { scam = await lookupScamalytics(proxy, exitIp); } catch (e) { scam = { _err: e.message }; }
      console.log(`  repute : ${verdictLine(ipapi, pcheck, scam)}`);
    }
    if (game) {
      const t = await chainTiming(proxy, game, samples);
      const st = statsOf(t);
      if (st) {
        const delta = directBase ? st.avg - directBase.avg : null;
        console.log(`  chain CONNECT to ${game.host}:${game.port}: min ${st.min}ms avg ${st.avg}ms max ${st.max}ms${st.fails ? ` (${st.fails} failed)` : ''}${delta != null ? ` — +${delta}ms over direct` : ''}`);
      } else console.log(`  chain CONNECT: all ${samples} samples failed`);
    }
    if (rotN > 1) {
      const seen = new Set();
      for (let i = 0; i < rotN; i++) {
        try { const g = await lookupIpApi(proxy, ''); if (g && g.query) seen.add(g.query); } catch { /* */ }
        if (i < rotN - 1) await sleep(3000);
      }
      console.log(`  rotation: ${seen.size} distinct exit IP(s) over ${rotN} connections ${seen.size > 1 ? '⚠ EXITS ROTATE — identity↔IP consistency broken' : '— pinned ✓'}`);
    }
    if (soakSec) { const r = await soak(proxy, soakTarget, soakSec); printSoak(r, soakSec); }
    console.log('');
  }

  console.log('reading: proxy:YES / hosting:YES / type VPN-SOCKS-Business / fraud>25 => publicly flagged exit class;');
  console.log('chain avg >> direct avg => server-measured request/response latency is inflated by the detour;');
  console.log('soak gaps>2s or tunnel death => the GATEWAY stalls long-lived streams (game server possibly innocent).');
}

function printSoak(r, sec) {
  if (!r) return;
  console.log(`  soak ${sec}s: ${r.survived ? 'upgrade OK' : 'UPGRADE FAILED'} | sent ${r.sent} echoed ${r.echoed} | max gap ${(r.maxGapMs / 1000).toFixed(1)}s | gaps>2s: ${r.gapsOver2s}${r.closeCode != null ? ` | close ${r.closeCode}` : ''}${r.err ? ` | err ${r.err}` : ''}`);
  console.log(r.survived && r.gapsOver2s === 0 ? '  -> data flowed continuously through the chain: the gateway network is NOT the staller' : '  -> stalls/death through the chain: audit the gateway before blaming the game');
}

// direct soak (baseline for the soak target)
async function soakDirect(targetUrl, seconds) {
  let WebSocket;
  try { WebSocket = require('ws'); } catch { return null; }
  const t0 = Date.now();
  const res = { sent: 0, echoed: 0, maxGapMs: 0, gapsOver2s: 0, survived: false, closeCode: null, err: null };
  try {
    const ws = new WebSocket(targetUrl, { handshakeTimeout: 15000, headers: { 'User-Agent': UA_BROWSER } });
    const done = new Promise((resolve) => { res._resolve = resolve; });
    ws.on('open', () => { res.survived = true; const iv = setInterval(() => { if (Date.now() - t0 > seconds * 1000) { clearInterval(iv); try { ws.close(1000); } catch { /* */ } return; } res.sent++; try { ws.send(`probe-${res.sent}`); } catch { /* */ } }, 1000); });
    ws.on('message', () => { const now = Date.now(); const gap = now - (res.lastMsg || now); res.lastMsg = now; res.echoed++; if (gap > res.maxGapMs) res.maxGapMs = gap; if (gap > 2000) res.gapsOver2s++; });
    ws.on('close', (c) => { res.closeCode = c; res._resolve(res); });
    ws.on('error', (e) => { res.err = e.message; res._resolve(res); });
    setTimeout(() => { try { ws.terminate(); } catch { /* */ } res._resolve(res); }, seconds * 1000 + 12000);
    return await done;
  } catch (e) { res.err = e.message; return res; }
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
