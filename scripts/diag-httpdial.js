#!/usr/bin/env node
'use strict';
/* diag: reproduce the bot's exact utls dial (connectPipe) through an
 * http:// proxy line and print the raw curl error. Usage:
 *   node scripts/diag-httpdial.js <full-proxy-url> [wss-url]
 */
require('../lib/impers-cache');
const { connectPipe } = require('../lib/tls-pipe');
const { profileForUA } = require('../lib/tls-profiles');

const proxyUrl = process.argv[2];
const gameUrl = process.argv[3] || 'wss://213-245-254-51-ip.gota.io:1503';
const { parseProxy } = require('../lib/manager');

function run(kind, proxy) {
  const profile = { target: 'chrome136', ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36' };
  const t0 = Date.now();
  return connectPipe({ url: gameUrl, profile, proxy, proxyKind: kind, connectTimeoutSec: 15 })
    .then((res) => {
      const ms = Date.now() - t0;
      if (res.ok) { console.log(`[${kind}] OK in ${ms}ms — TLS pipe established`); try { res.pipe.destroy(); } catch {} return true; }
      console.log(`[${kind}] FAILED in ${ms}ms — err=${JSON.stringify(res.err)}`);
      return false;
    })
    .catch((e) => { console.log(`[${kind}] EXCEPTION in ${Date.now() - t0}ms — ${e.message}`); return false; });
}

(async () => {
  const p = parseProxy(proxyUrl);
  if (!p) { console.log('bad proxy url'); process.exit(1); }
  console.log(`proxy ${p.protocol}://${p.host}:${p.port} user=…${String(p.username).slice(-24)}`);
  const okHttp = await run('http', p);
  const p2 = { ...p, port: 1080 };
  const okSocks = await run('socks5', p2);
  console.log(`summary: http@${p.port}=${okHttp ? 'OK' : 'FAIL'} · socks5@1080=${okSocks ? 'OK' : 'FAIL'}`);
  process.exit(okHttp || okSocks ? 0 : 1);
})();
