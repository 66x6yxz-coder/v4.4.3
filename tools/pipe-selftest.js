'use strict';
// pipe + ws-lib selftest against tools/tls-echo.js
const WebSocket = require('ws');
const { connectPipe } = require('../lib/tls-pipe');
const { PROFILE_POOL, wsHeaders } = require('../lib/tls-profiles');

async function main() {
  const port = process.argv.includes('--port') ? process.argv[process.argv.indexOf('--port') + 1] : '9443';
  for (const p of PROFILE_POOL) {
    const res = await connectPipe({ url: `wss://localhost:${port}/`, profile: p, verify: false });
    if (!res.ok) { console.log(`[pipe] ${p.target}: PIPE FAIL ${res.err}`); continue; }
    const ws = new WebSocket(`ws://localhost:${port}/`, {
      headers: wsHeaders(p, 'https://gota.io'),
      agent: res.agent,
      perMessageDeflate: true,
      handshakeTimeout: 8000,
    });
    const verdict = await new Promise((r) => {
      const to = setTimeout(() => r('timeout'), 8000);
      ws.on('open', () => ws.send(Buffer.from([0xf0, 0x05])));
      ws.on('message', (m) => { clearTimeout(to); r(`open, echo ${m.length}B ${Buffer.from(m).toString('hex').slice(0, 12)}`); });
      ws.on('error', (e) => { clearTimeout(to); r(`ERR ${e.message}`); });
    });
    console.log(`[pipe] ${p.target}: ${verdict}`);
    try { ws.terminate(); } catch {}
    try { res.pipe.destroy(); } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  process.exit(0);
}
main().catch((e) => { console.error(e); process.exit(1); });
