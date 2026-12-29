'use strict';
/*
 * tools/tls-check.js — v3.4.1 per-proxy TLS identity verification.
 *
 * For every proxy in proxies.txt (config.json mains first), dial
 * https://tls.peet.ws/api/all THROUGH the proxy with the SAME impersonate
 * target the game bots use (lib/tls-profiles.js assignment), and print:
 *
 *   proxy            exit IP seen by the internet (IP-leak check)
 *   transport        http / socks5 (autodetected, what actually worked)
 *   target           curl-impersonate target (the ClientHello identity)
 *   JA3 / JA4        what the network actually SAW for that connection
 *   exit profile     https://gota.io server list fetched through the proxy
 *
 * This is the "did both layers really use the fingerprint we generated"
 * debug feature: the table proves per-proxy distinctness and browser-realism
 * of the exact ClientHello each bot will send to the game server.
 *
 *   node tools/tls-check.js               # all proxies
 *   node tools/tls-check.js --proxy 3     # one proxy (pool index)
 */

const fs = require('fs');
const path = require('path');
const { parseProxies, loadProxyFile } = require('../lib/manager');

function mask(s) { return s ? `${String(s).slice(0, 2)}***` : '-'; }

async function main() {
  const argv = process.argv.slice(2);
  const cfgFile = argv.includes('--config') ? argv[argv.indexOf('--config') + 1] : path.join(__dirname, '..', 'config.json');
  const cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));

  // build the same pool the manager uses
  const seen = new Set(parseProxies(cfg.proxies).map((p) => `${p.host}:${p.port}`));
  const file = cfg.proxiesFile != null ? String(cfg.proxiesFile) : 'proxies.txt';
  const abs = path.isAbsolute(file) ? file : path.join(process.cwd(), file);
  const loaded = loadProxyFile(abs);
  const pool = [...parseProxies(cfg.proxies), ...((loaded && loaded.proxies) || []).filter((p) => !seen.has(`${p.host}:${p.port}`))];
  if (!pool.length) { console.log('no proxies in the pool (config.json + proxies.txt)'); return; }
  let only = null;
  if (argv.includes('--proxy')) only = parseInt(argv[argv.indexOf('--proxy') + 1], 10);

  const { profileForProxy } = require('../lib/tls-profiles');
  const m = await import('impers');
  await m.isUsingImpersonate();

  const enc = (p) => ({
    http: `http://${encodeURIComponent(p.username || '')}:${encodeURIComponent(p.password || '')}@${p.host}:${p.port}`,
    socks5h: `socks5h://${encodeURIComponent(p.username || '')}:${encodeURIComponent(p.password || '')}@${p.host}:${p.port}`,
  });

  console.log(`checking ${only != null ? 1 : pool.length} proxy(ies) — TLS identity per proxy, exit IP, and the gota server list through each exit\n`);

  const rows = [];
  for (let i = 0; i < pool.length; i++) {
    if (only != null && i !== only) continue;
    const p = pool[i];
    const profile = profileForProxy(p);
    const urls = enc(p);
    const row = { idx: i, proxy: `${p.host}:${p.port}`, user: mask(p.username), target: profile.target, transport: null, exitIp: null, ja3: null, ja4: null, err: null, server: null };
    for (const kind of ['socks5', 'http']) {
      const url = kind === 'socks5' ? urls.socks5h : urls.http;
      try {
        const t0 = Date.now();
        const r = await m.fetch('https://tls.peet.ws/api/all', {
          impersonate: profile.target,
          proxy: url,
          timeout: 12,
          headers: { 'User-Agent': profile.ua, 'Accept': '*/*' },
        });
        const j = await r.json();
        row.transport = kind;
        row.exitIp = (j.ip || '').split(':')[0];
        row.ja3 = (j.tls && j.tls.ja3) || null;
        row.ja4 = (j.tls && j.tls.ja4) || null;
        row.ms = Date.now() - t0;
        break;
      } catch (e) { row.err = e.message; }
    }
    if (row.exitIp) {
      // the gota server list through the SAME proxy+identity (proves the
      // exit can reach gota's auth API — the sandbox/direct IP is blocked)
      try {
        const urls2 = enc(p);
        const r2 = await m.fetch('https://accounts.gota.io/api/v2/utilities/servers', {
          impersonate: profile.target,
          proxy: row.transport === 'socks5' ? urls2.socks5h : urls2.http,
          timeout: 12,
          headers: { 'User-Agent': profile.ua, 'Accept': 'application/json', 'Origin': 'https://gota.io', 'Referer': 'https://gota.io/' },
        });
        const t2 = await r2.text();
        try {
          const j2 = JSON.parse(t2);
          const list = Array.isArray(j2) ? j2 : (j2.servers || j2.data || []);
          row.server = list.length ? `${list.length} servers` : t2.slice(0, 60).replace(/\s+/g, ' ');
          global.GOTA_SERVERS = list;
        } catch { row.server = `html? ${t2.slice(0, 40).replace(/\s+/g, ' ')}`; }
      } catch (e) { row.server = `FAIL ${e.message}`; }
    }
    rows.push(row);
    const st = row.exitIp ? `${row.transport} ${row.ms}ms exit=${row.exitIp}` : `FAIL (${row.err})`;
    console.log(`[${row.idx}] ${row.proxy} user=${row.user} → ${row.target}`);
    console.log(`     ${st}`);
    if (row.ja4) console.log(`     JA4 ${row.ja4}\n     JA3 ${row.ja3}`);
    if (row.server != null) console.log(`     gota servers: ${row.server}`);
    console.log('');
  }

  // distinctness summary
  const ja4s = new Set(rows.filter((r) => r.ja4).map((r) => r.ja4));
  const targets = new Set(rows.map((r) => r.target));
  console.log(`summary: ${rows.length} checked, ${rows.filter((r) => r.exitIp).length} alive, ` + `${targets.size} distinct TLS targets, ${ja4s.size} distinct JA4s on the wire` + (ja4s.size < rows.filter((r) => r.ja4).length ? ' (shared JA4s are normal — real Chrome majors share ClientHellos; the target/UA identity stays per-proxy)' : ''));
}

main().catch((e) => { console.error(e); process.exit(1); });
