#!/usr/bin/env node
'use strict';
/*
 * tools/account-check.js — is the geekproxy account alive, from THIS machine?
 *
 *   node tools/account-check.js
 *
 * This answers the question that decides everything else. It reads proxies.txt,
 * does the raw SOCKS5 username/password handshake against the gateway, and prints
 * the verdict in plain words. Run it whenever every bot says "connect failed via
 * all transports".
 */

const path = require('path');
const { parseProxies, loadProxyFile } = require(path.join(__dirname, '..', 'lib', 'manager'));
const { probe } = require(path.join(__dirname, '..', 'lib', 'proxy-auth'));

(async () => {
  const file = loadProxyFile(path.join(__dirname, '..', 'proxies.txt'));
  const pool = parseProxies((file && file.proxies) || []);
  if (!pool.length) { console.log('no proxies in proxies.txt'); process.exit(1); }

  let anyOk = false;
  for (let i = 0; i < pool.length && i < 3; i++) {
    const r = await probe(pool[i], 8000);
    if (r.ok) anyOk = true;
    console.log(`[${i}] ${pool[i].host}:${pool[i].port} (${pool[i].protocol})`);
    console.log(`    ${r.ok ? 'ACCEPTED' : 'REJECTED'} — ${r.stage}: ${r.detail}`);
  }
  console.log('');
  console.log(anyOk
    ? 'account is ALIVE from this machine — the farm can dial. node tools/warm-all.js'
    : 'account is REFUSING auth from this machine.\n' +
      'Either the traffic/balance is exhausted (check the geekproxy dashboard),\n' +
      'or this source IP is flagged. The farm will stop at the account gate\n' +
      'until this prints ACCEPTED.');
  process.exit(anyOk ? 0 : 1);
})();
