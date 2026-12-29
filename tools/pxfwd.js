#!/usr/bin/env node
'use strict';
/*
 * tools/pxfwd.js — local HTTP-CONNECT → geekproxy forwarder (session 20).
 *
 * Chromium can't authenticate against an upstream proxy, so this little
 * forwarder listens on 127.0.0.1:<port> as a plain HTTP proxy (CONNECT only)
 * and dials the upstream geekproxy SOCKS5 (or HTTP) with the session
 * credentials given on the CLI. The browser then uses
 *   --proxy-server=http://127.0.0.1:<port>
 * and every byte it sends egresses through the SAME residential exit the
 * bot tests use (same session id → same sticky exit).
 *
 *   node tools/pxfwd.js 8118 socks5 gtp319ad3c3-...-time-120 773b9d81 rst.geekproxy.net 1080
 *   node tools/pxfwd.js 8118 http   <user> <pass> rst.geekproxy.net 8989
 */

const net = require('net');

const [LISTEN, KIND, USER, PASS, HOST, PORT] = process.argv.slice(2);
if (!LISTEN || !KIND || !USER || !PASS || !HOST || !PORT) {
  console.error('usage: node tools/pxfwd.js <listenPort> <socks5|http> <user> <pass> <host> <port>');
  process.exit(1);
}

function socks5Upstream(dstHost, dstPort, cb) {
  const sock = net.connect(+PORT, HOST, () => {
    // greeting: methods no-auth(0) + user/pass(2)
    sock.write(Buffer.from([0x05, 0x02, 0x00, 0x02]));
  });
  let stage = 0;
  const onErr = (e) => cb(e);
  sock.on('error', onErr);
  sock.on('close', () => { if (stage < 90) cb(new Error('upstream closed early')); });
  sock.on('data', function onData(buf) {
    if (stage === 0) { // method choice
      if (buf[0] !== 0x05 || (buf[1] !== 0x00 && buf[1] !== 0x02)) return cb(new Error(`bad socks greeting reply ${buf.toString('hex')}`));
      if (buf[1] === 0x02) { // user/pass subnegotiation
        const u = Buffer.from(USER, 'utf8'); const p = Buffer.from(PASS, 'utf8');
        sock.write(Buffer.concat([Buffer.from([0x01, u.length]), u, Buffer.from([p.length]), p]));
        stage = 1;
      } else { sendRequest(); }
    } else if (stage === 1) { // auth result
      if (buf[1] !== 0x00) return cb(new Error(`socks auth failed (${buf.toString('hex')})`));
      sendRequest();
    } else if (stage === 2) { // connect result
      if (buf[1] !== 0x00) return cb(new Error(`socks connect refused (code ${buf[1]})`));
      sock.removeListener('data', onData);
      sock.removeListener('error', onErr);
      stage = 90;
      cb(null, sock);
    }
    function sendRequest() {
      const h = Buffer.from(dstHost, 'utf8');
      sock.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x03, h.length]), h, Buffer.from([(dstPort >> 8) & 0xff, dstPort & 0xff])]));
      stage = 2;
    }
  });
}

function httpUpstream(dstHost, dstPort, cb) {
  const sock = net.connect(+PORT, HOST, () => {
    sock.write(`CONNECT ${dstHost}:${dstPort} HTTP/1.1\r\nHost: ${dstHost}:${dstPort}\r\nProxy-Authorization: Basic ${Buffer.from(`${USER}:${PASS}`).toString('base64')}\r\n\r\n`);
  });
  let head = '';
  sock.on('error', (e) => cb(e));
  sock.on('data', function onData(buf) {
    head += buf.toString('latin1');
    if (head.includes('\r\n\r\n')) {
      sock.removeListener('data', onData);
      const code = +(head.split(' ')[1] || 0);
      if (code !== 200) return cb(new Error(`upstream CONNECT → ${code}`));
      // any bytes already read past the header belong to the tunnel
      const rest = Buffer.from(head.slice(head.indexOf('\r\n\r\n') + 4), 'latin1');
      cb(null, sock, rest);
    }
  });
}

net.createServer((client) => {
  let header = '';
  client.on('error', () => {});
  client.on('data', function onHead(buf) {
    header += buf.toString('latin1');
    if (!header.includes('\r\n\r\n')) return;
    client.removeListener('data', onHead);
    const line = header.split('\r\n')[0];
    const m = /^CONNECT (\S+):(\d+) /.exec(line);
    if (!m) { client.end('HTTP/1.1 405 only CONNECT\r\n\r\n'); return; }
    console.log(`[pxfwd] CONNECT ${m[1]}:${m[2]}`);
    const dial = KIND === 'socks5' ? socks5Upstream : httpUpstream;
    dial(m[1], +m[2], (err, up, pre) => {
      if (err) { client.end('HTTP/1.1 502 upstream fail\r\n\r\n'); console.error(`[pxfwd] ${m[1]}:${m[2]} → ${err.message}`); return; }
      client.write('HTTP/1.1 200 Connection established\r\n\r\n');
      if (pre && pre.length) client.write(pre);
      up.pipe(client); client.pipe(up);
      const bye = () => { try { up.destroy(); client.destroy(); } catch { /* */ } };
      up.on('error', bye); up.on('close', bye); client.on('close', bye);
    });
  });
}).listen(+LISTEN, '127.0.0.1', () => console.log(`[pxfwd] 127.0.0.1:${LISTEN} → ${KIND} ${HOST}:${PORT} (user ${USER.slice(0, 24)}…)`));
