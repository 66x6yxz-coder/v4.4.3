'use strict';
/*
 * tools/tls-echo.js — local TLS + WebSocket echo server that captures and
 * prints the ClientHello (JA3 + JA4 + ALPN + SNI) of every connection.
 *
 *   node tools/tls-echo.js            # listens on :9443 (wss)
 *   node tools/tls-echo.js --client   # connects with every TLS profile
 *
 * Design: a raw TCP tee on :9443 parses the first ClientHello record (JA3/
 * JA4 computed the way public databases do, GREASE stripped), then splices the
 * connection through to a real TLS+WS server on an internal port. The WS
 * server echoes binary frames and first sends a fake gota welcome burst —
 * so the client side exercises the EXACT path a game dial uses (TLS +
 * upgrade + binary frames both ways), with the fingerprint logged per dial.
 */

const net = require('net');
const tls = require('tls');
const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const args = process.argv.slice(2);
const PORT = parseInt(args.includes('--port') ? args[args.indexOf('--port') + 1] : '9443', 10);
const isClient = args.includes('--client');

// ---------------------------------------------------------------- certs
const CERT_DIR = path.join(__dirname, 'tls-echo-certs');
function ensureCert() {
  const key = path.join(CERT_DIR, 'key.pem');
  const crt = path.join(CERT_DIR, 'cert.pem');
  if (fs.existsSync(key) && fs.existsSync(crt)) return { key, crt };
  fs.mkdirSync(CERT_DIR, { recursive: true });
  execSync(`openssl req -x509 -newkey rsa:2048 -keyout "${key}" -out "${crt}" -days 2 -nodes -subj "/CN=localhost" 2>/dev/null`);
  return { key, crt };
}

// ---------------------------------------------------------------- ClientHello parser (JA3/JA4)
const GREASE = new Set([0x0a0a, 0x1a1a, 0x2a2a, 0x3a3a, 0x4a4a, 0x5a5a, 0x6a6a, 0x7a7a, 0x8a8a, 0x9a9a, 0xaaaa, 0xbaba, 0xcaca, 0xdada, 0xeaea, 0xfafa]);

function parseClientHello(buf) {
  if (buf[0] !== 0x16) throw new Error('not a handshake record');
  let o = 5;
  if (buf[o] !== 0x01) throw new Error('not a ClientHello');
  const hsLen = (buf[o + 1] << 16) | (buf[o + 2] << 8) | buf[o + 3];
  o += 4;
  const end = o + hsLen;
  o += 2; o += 32; // version + random
  const sidLen = buf[o]; o += 1 + sidLen;
  const csLen = buf.readUInt16BE(o); o += 2;
  const ciphers = [];
  for (let i = 0; i < csLen; i += 2) ciphers.push(buf.readUInt16BE(o + i));
  o += csLen;
  const compLen = buf[o]; o += 1 + compLen;
  const extLen = buf.readUInt16BE(o); o += 2;
  const exts = [];
  const extData = {};
  const extEnd = Math.min(o + extLen, end, buf.length);
  while (o + 4 <= extEnd) {
    const type = buf.readUInt16BE(o);
    const len = buf.readUInt16BE(o + 2);
    const dStart = o + 4;
    exts.push(type);
    if (type === 0x0000) { let p = dStart + 2; p++; const nLen = buf.readUInt16BE(p); p += 2; extData.sni = buf.toString('ascii', p, p + nLen); }
    else if (type === 0x0010) { let p = dStart + 2; const protos = []; while (p < dStart + len) { const l = buf[p]; p++; protos.push(buf.toString('ascii', p, p + l)); p += l; } extData.alpn = protos; }
    else if (type === 0x000d) { const l = buf.readUInt16BE(dStart); const sigs = []; for (let i = 0; i < l; i += 2) sigs.push(buf.readUInt16BE(dStart + 2 + i)); extData.sigalgs = sigs; }
    else if (type === 0x000a) { const l = buf.readUInt16BE(dStart); const groups = []; for (let i = 0; i < l; i += 2) groups.push(buf.readUInt16BE(dStart + 2 + i)); extData.groups = groups; }
    else if (type === 0x000b) { const l = buf[dStart]; const fmts = []; for (let i = 0; i < l; i++) fmts.push(buf[dStart + 1 + i]); extData.formats = fmts; }
    o = dStart + len;
  }
  const strip = (a) => a.filter((x) => !GREASE.has(x));
  const ja3 = `771,${strip(ciphers).join('-')},${strip(exts).join('-')},${strip(extData.groups || []).join('-')},${strip(extData.formats || []).join('-')}`;
  const ja3Hash = crypto.createHash('md5').update(ja3).digest('hex');
  // JA4 partB = sha256[:12] of the cipher list as 4-digit HEX, numerically
  // sorted (verified against the canonical Chrome value 8daaf6152771 and
  // against tls.peet.ws). partA counts are spec-exact. partC here uses the
  // spec-shaped hex4 format but may differ from vendors' exact GREASE rules
  // — treat peet's live JA4 as the authoritative value.
  const sC = strip(ciphers).sort((a, b) => a - b);
  const sE = strip(exts).filter((e) => e !== 0 && e !== 16 && e !== 13).sort((a, b) => a - b);
  const sS = strip(extData.sigalgs || []).sort((a, b) => a - b);
  const hx = (a) => a.map((x) => x.toString(16).padStart(4, '0'));
  const partA = `t13d${extData.sni ? 'd' : 'i'}${String(sC.length).padStart(2, '0')}${String(strip(exts).length).padStart(2, '0')}${extData.alpn && extData.alpn.length ? extData.alpn[0] : '00'}`;
  const partB = crypto.createHash('sha256').update(hx(sC).join(',')).digest('hex').slice(0, 12);
  const partC = `${hx(sE).join('-')}_${hx(sS).join('-')}`;
  return { ja3, ja3Hash, ja4: `${partA}_${partB}_${partC}`, alpn: extData.alpn || [], sni: extData.sni || null, ciphers: strip(ciphers), exts: strip(exts), sigalgs: extData.sigalgs || [], groups: extData.groups || [] };
}

// ---------------------------------------------------------------- backend: real TLS+WS echo
function startServer() {
  const { key, crt } = ensureCert();
  const wss = new WebSocketServer({ noServer: true });
  const tlsSrv = tls.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(crt), ALPNProtocols: ['http/1.1'] }, (s) => s.destroy());
  tlsSrv.on('secureConnection', () => { /* negotiated */ });
  const httpsSrv = new net.Server(); // placeholder — replaced below

  // simple TLS server that ALSO speaks the minimal HTTP upgrade:
  const BACK = 9442;
  const back = tls.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(crt), ALPNProtocols: ['http/1.1'] });
  back.on('secureConnection', (s) => {
    let buf = Buffer.alloc(0);
    let upgraded = false;
    s.on('data', (d) => {
      if (upgraded) return;
      buf = Buffer.concat([buf, d]);
      const idx = buf.indexOf(Buffer.from('\r\n\r\n'));
      if (idx < 0) return;
      const head = buf.subarray(0, idx).toString('latin1');
      const rest = buf.subarray(idx + 4);
      const headers = {};
      for (const line of head.split('\r\n').slice(1)) {
        const i = line.indexOf(':');
        if (i > 0) headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
      }
      if (!headers.upgrade) {
        console.log(`      (no upgrade header — head was: ${JSON.stringify(head.slice(0, 160))})`);
        s.write('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nhi');
        return;
      }
      wss.handleUpgrade({ headers, method: 'GET' }, s, rest, (ws) => {
        upgraded = true;
        const keys = Object.keys(headers).filter((k) => /user-agent|origin|sec-websocket-ext|sec-gpc|accept-language|cache-control|pragma|accept-encoding|sec-ch-ua|sec-fetch/.test(k));
        console.log(`      WS UPGRADE OK: ${keys.map((k) => `${k}: ${headers[k]}`).join(' | ')}`);
        ws.send(Buffer.from([0x40, 0x0d, 0xf3, 0x0e, 0x00, 0x00, 0x00, 0x00])); // fake gota welcome burst
        ws.on('message', (m) => ws.send(Buffer.from(m)));
        ws.on('close', (c) => console.log(`      WS closed ${c}`));
      });
    });
  });
  back.listen(BACK, '127.0.0.1', () => {
    // front: raw tee that parses the ClientHello, then splices to the backend
    let n = 0;
    net.createServer((front) => {
      const id = ++n;
      let frontBuf = Buffer.alloc(0);
      let parsed = false;
      let backSock = null;
      const tee = (chunk) => {
        if (parsed) return;
        frontBuf = Buffer.concat([frontBuf, chunk]);
        if (frontBuf.length < 5) return;
        const recLen = frontBuf.readUInt16BE(3);
        if (frontBuf.length < 5 + recLen) return; // wait for the full record
        try {
          const hello = parseClientHello(frontBuf);
          console.log(`[#${id}] ClientHello  SNI=${hello.sni || '-'}  ALPN=${hello.alpn.join(',') || '(none)'}`);
          console.log(`[#${id}]   JA4 = ${hello.ja4}`);
          console.log(`[#${id}]   JA3 = ${hello.ja3}`);
        } catch (e) { console.error(`[#${id}] ClientHello parse failed: ${e.message}`); }
        parsed = true;
        backSock = net.connect(BACK, '127.0.0.1', () => {
          backSock.write(frontBuf); // replay what we captured
          frontBuf = null;
          backSock.pipe(front);
          front.pipe(backSock);
          front.removeListener('data', tee);
        });
        backSock.on('error', (e) => console.error(`[#${id}] backend error: ${e.message}`));
      };
      front.on('data', tee);
      front.on('error', () => {});
    }).listen(PORT, () => console.log(`tls-echo listening on wss://localhost:${PORT} (self-signed; use verify:false)`));
  });
}

// ---------------------------------------------------------------- client (selftest)
async function runClient() {
  const { connectTLS } = require('../lib/tls-transport');
  const { PROFILE_POOL } = require('../lib/tls-profiles');
  for (const p of PROFILE_POOL) {
    const res = await connectTLS({
      url: `wss://localhost:${PORT}/`,
      profile: p,
      verify: false,
      headers: {
        'Origin': 'https://gota.io',
        'User-Agent': p.ua,
        'Accept-Language': 'en-US,en;q=0.9,de;q=0.8',
      },
    });
    if (!res.ok) { console.log(`[client] ${p.target}: FAIL ${res.err}`); continue; }
    const ws = res.ws;
    const welcome = await new Promise((r) => { const to = setTimeout(() => r(null), 4000); ws.on('message', (m) => { clearTimeout(to); r(Buffer.from(m)); }); });
    ws.start();
    const probe = Buffer.from([0xf0, 0x05]);
    await ws.send(probe);
    const echo = await new Promise((r) => { const to = setTimeout(() => r(null), 4000); ws.on('message', (m) => { clearTimeout(to); r(Buffer.from(m)); }); });
    console.log(`[client] ${p.target}: welcome=${welcome ? welcome.length + 'B' : 'NONE'} echo=${echo ? (echo.equals(probe) ? 'OK' : echo.length + 'B') : 'NONE'}\n`);
    await ws.close();
    await new Promise((r) => setTimeout(r, 300));
  }
  process.exit(0);
}

if (isClient) runClient().catch((e) => { console.error(e); process.exit(1); });
else startServer();
