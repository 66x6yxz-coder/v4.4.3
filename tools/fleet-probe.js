#!/usr/bin/env node
'use strict';
/*
 * tools/fleet-probe.js — which gota game-server instances are alive right now (v4.1.4).
 *
 * The fleet hosts are raw-IP game servers (Cloudflare does NOT front the WS
 * ports — proven 2026-12-25: a bot dialed wss://…:1501 from a CF-walled
 * datacenter IP and completed the full handshake with no cf_clearance at all).
 * TLS-connect each host:port, report the live ones, and remind which are known
 * BURNED for your exit pool (exits.json).
 *
 *   node tools/fleet-probe.js                     # default fleet scan
 *   node tools/fleet-probe.js --host 213-245-254-51-ip.gota.io --ports 1501-1508
 *
 * Alive ≠ healthy: an instance can accept your TCP/TLS and still 1008-sweep a
 * cold exit ~30 s in. This tool answers "is the door open", not "will the
 * session live" — that is what the warm → probe-bot loop decides.
 */
const tls = require('tls');

const args = process.argv.slice(2);
function flag(name) {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : null;
}

const HOSTS = [
  '213-245-254-51-ip.gota.io',
  '212-245-254-51-ip.gota.io',
];
const PORTS = [1501, 1502, 1503, 1504, 1505, 1506, 1507, 1508];

const hostArg = flag('host');
const hosts = hostArg ? [hostArg] : HOSTS;
let ports = PORTS;
const portsArg = flag('ports');
if (portsArg) {
  const m = /^(\d+)-(\d+)$/.exec(portsArg);
  ports = m ? Array.from({ length: +m[2] - +m[1] + 1 }, (_, i) => +m[1] + i) : portsArg.split(',').map(Number);
}

(async () => {
  const t0 = Date.now();
  const results = await Promise.all(hosts.flatMap((h) => ports.map((p) => new Promise((res) => {
    const s = tls.connect(p, h, { servername: h, rejectUnauthorized: false }, () => { s.destroy(); res({ h, p, ok: true }); });
    s.setTimeout(4000, () => { s.destroy(); res({ h, p, ok: false }); });
    s.on('error', () => res({ h, p, ok: false }));
  }))));
  const alive = results.filter((r) => r.ok);
  for (const r of alive) console.log(`${r.h}:${r.p}  ALIVE`);
  console.log(`\n${alive.length}/${results.length} instances alive (${Date.now() - t0} ms).`);
  console.log('Alive is necessary, not sufficient — a cold/unwarmed exit still gets the 1008 "Invalid session" sweep ~30 s in.');
})();
