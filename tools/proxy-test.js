'use strict';
/*
 * tools/proxy-test.js — v3.4.1 end-to-end proxy test: for every proxy in
 * proxies.txt, dial the REAL game server through it with that proxy's OWN TLS
 * identity (per-proxy impersonated ClientHello + matching UA), run the FULL
 * connect-only handshake (joinMode "hold": f0 05 + 01 spectate, then the live
 * 7A → 7B + e2 + 7d → 47 ack → e5 → 7e → 7c → 68 flow), and report how far
 * each connection got:
 *
 *   transport  which proxy kind actually carried the dial (socks5/http)
 *   101        WS upgrade completed through proxy+impersonated TLS
 *   7A         the server issued a challenge (IP NOT flagged, TLS accepted)
 *   auth       our 7B/e2/7d/7e all sent and the socket stayed open
 *   died       close code + reason (1008 auth verdict / 1013 rate limit /
 *              no-challenge = pre-auth IP refusal)
 *   lived      ms from open to close — the Wall-B metric (~1.1s = TLS flag)
 *
 *   node tools/proxy-test.js                          # all proxies, hold mode
 *   node tools/proxy-test.js --proxy 3                 # one proxy
 *   node tools/proxy-test.js --url wss://host:1501/    # pin the game server
 *   node tools/proxy-test.js --hold-sec 40             # how long to watch
 */

const fs = require('fs');
const path = require('path');
const { Bot } = require('../lib/bot');
const { parseProxies, loadProxyFile } = require('../lib/manager');
const { profileForProxy } = require('../lib/tls-profiles');

function main() {
  const argv = process.argv.slice(2);
  const flag = (n, d) => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };
  const cfgFile = flag('config', path.join(__dirname, '..', 'config.json'));
  const cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
  const holdSec = parseInt(flag('hold-sec', '25'), 10);
  const gapMs = parseInt(flag('gap-ms', '3200'), 10);

  const seen = new Set(parseProxies(cfg.proxies).map((p) => `${p.host}:${p.port}`));
  const file = cfg.proxiesFile != null ? String(cfg.proxiesFile) : 'proxies.txt';
  const abs = path.isAbsolute(file) ? file : path.join(process.cwd(), file);
  const loaded = loadProxyFile(abs);
  const pool = [...parseProxies(cfg.proxies), ...((loaded && loaded.proxies) || []).filter((p) => !seen.has(`${p.host}:${p.port}`))];
  if (!pool.length) { console.log('no proxies in the pool (config.json + proxies.txt)'); return; }
  let only = null;
  if (argv.includes('--proxy')) only = parseInt(flag('proxy', '0'), 10);

  const url = flag('url', cfg.testUrl);
  if (!url) { console.log('no --url and no testUrl in config.json'); return; }
  const origin = cfg.pageOrigin || 'https://gota.io';

  const tCfg = { ...cfg, testMode: true, verbose: false, count: 1, joinMode: 'hold', transport: 'utls' };
  const results = [];
  const bots = [];

  console.log(`proxy-test: ${only != null ? 1 : pool.length} proxy(ies) → ${url} [connect-only hold, per-proxy impersonated TLS, stagger ${gapMs}ms]\n`);

  let scheduled = 0;
  for (let i = 0; i < pool.length; i++) {
    if (only != null && i !== only) continue;
    const proxy = pool[i];
    const profile = profileForProxy(proxy);
    const delay = scheduled++ * gapMs;
    setTimeout(() => {
      const r = { idx: i, proxy: `${proxy.host}:${proxy.port}`, target: profile.target, log: [], opened: false, saw7A: false, authed: false, sawWorld: false, died: null, livedMs: 0, transport: null };
      results.push(r);
      const bot = new Bot({
        id: i,
        gameUrl: url,
        origin,
        userAgent: profile.ua,
        tlsProfile: profile,
        proxy,
        profile: 'camlan',
        stdKeys: cfg.stdKeys || null,
        joinMode: 'hold',
        transport: 'utls',
        cfg: tCfg,
      });
      bot.on('log', (line) => {
        r.log.push(line);
        if (/connected to/.test(line)) { r.opened = true; r.openAt = Date.now(); const m = /via (\w+)\//.exec(line); if (m) r.transport = m[1]; }
        if (/◀7A ver=/.test(line)) r.saw7A = true;
        if (/▶7d/.test(line)) r.authed = true;
        if (/observing \(spectate/.test(line) || /alive — 0x02/.test(line)) r.holding = true;
        console.log(`  ${line}`);
      });
      bots.push(bot);
      bot.on('dead', (b, reason) => {
        r.died = reason || 'dead';
        r.livedMs = r.openAt ? Date.now() - r.openAt : 0;
        summarize(r);
      });
      bot.start();
    }, delay);
  }

  function summarize(r) {
    console.log(`\n  → [${r.idx}] ${r.proxy} (${r.target}): open=${r.opened}${r.transport ? `/${r.transport}` : ''} 7A=${r.saw7A} 7d=${r.authed} lived=${r.livedMs}ms died=${r.died}\n`);
  }

  const total = scheduled;
  setTimeout(() => {
    console.log('\n══════════ RESULTS ══════════');
    for (const r of results.sort((a, b) => a.idx - b.idx)) {
      const status = !r.opened ? 'NO-SOCKET' : (!r.saw7A ? 'NO-7A (pre-auth refusal)' : (r.died ? `${r.died} after ${r.livedMs}ms` : (r.holding ? 'PASSED AUTH — holding as spectator ✓' : `open, no verdict by cutoff`)));
      console.log(`[${String(r.idx).padStart(2)}] ${r.proxy.padEnd(21)} ${r.target.padEnd(10)} ${status}`);
    }
    const alive = results.filter((r) => r.opened && !r.died).length;
    const sevenA = results.filter((r) => r.saw7A).length;
    console.log(`\n${results.length} dialed, ${results.filter((r) => r.opened).length} opened, ${sevenA} got the 7A challenge, ${alive} still alive at cutoff`);
    for (const b of bots) { try { b.destroy(); } catch { /* */ } }
    process.exit(0);
  }, scheduled * gapMs + holdSec * 1000 + 6000);
}

main();
