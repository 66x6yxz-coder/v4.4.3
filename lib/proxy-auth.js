'use strict';
/*
 * lib/proxy-auth.js — is the proxy ACCOUNT alive? (v4.1.3)
 *
 * Why this exists: when the geekproxy account is out of quota / suspended, every
 * bot logs the same useless "connect failed via all transports" and the hub
 * spends a minute retrying nine of them. The real cause is one SOCKS5 byte:
 * the gateway answers the username/password sub-negotiation with status 0x01
 * ("rejected") — long before any destination is requested.
 *
 * This module speaks just enough of the protocol to read that byte, for both
 * proxy kinds, with no dependencies:
 *
 *   socks5  → greeting (0x05 0x01 0x02) → method 0x02 → userpass → status
 *   http    → CONNECT example.com:443 with Proxy-Authorization → status line
 *
 * probe(proxy, timeoutMs) → { ok, stage, detail }
 *   stage: 'tcp' | 'socks-greeting' | 'socks-auth' | 'http-connect' | 'ok'
 */

const net = require('net');

function readN(socket, n, timeoutMs) {
  return new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0);
    let done = false;
    const finish = (fn, arg) => { if (done) return; done = true; cleanup(); fn(arg); };
    const cleanup = () => {
      socket.removeListener('data', onData);
      socket.removeListener('error', onErr);
      socket.removeListener('close', onClose);
      clearTimeout(timer);
    };
    const timer = setTimeout(() => finish(reject, new Error('timeout')), timeoutMs);
    const onData = (d) => {
      buf = Buffer.concat([buf, d]);
      if (buf.length >= n) finish(resolve, buf.slice(0, n));
    };
    const onErr = (e) => finish(reject, e);
    const onClose = () => finish(reject, new Error('closed'));
    socket.on('data', onData);
    socket.on('error', onErr);
    socket.on('close', onClose);
  });
}

async function probeSocks5(proxy, timeoutMs) {
  const socket = net.connect({ host: proxy.host, port: proxy.port });
  try {
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('tcp timeout')), timeoutMs);
      socket.once('connect', () => { clearTimeout(t); resolve(); });
      socket.once('error', (e) => { clearTimeout(t); reject(e); });
    });
    socket.write(Buffer.from([0x05, 0x01, 0x02])); // offer username/password only
    const m = await readN(socket, 2, timeoutMs);
    if (m[0] !== 0x05) return { ok: false, stage: 'socks-greeting', detail: `not a SOCKS5 gateway (version 0x${m[0].toString(16)})` };
    if (m[1] === 0x00) return { ok: true, stage: 'ok', detail: 'no-auth accepted' };
    if (m[1] !== 0x02) return { ok: false, stage: 'socks-greeting', detail: `gateway refused userpass auth (method 0x${m[1].toString(16)})` };
    const user = Buffer.from(String(proxy.username || ''), 'utf8');
    const pass = Buffer.from(String(proxy.password || ''), 'utf8');
    if (user.length > 255 || pass.length > 255) return { ok: false, stage: 'socks-auth', detail: 'username/password too long for SOCKS5' };
    socket.write(Buffer.concat([Buffer.from([0x01, user.length]), user, Buffer.from([pass.length]), pass]));
    const a = await readN(socket, 2, timeoutMs);
    if (a[1] === 0x00) return { ok: true, stage: 'ok', detail: 'credentials accepted' };
    return { ok: false, stage: 'socks-auth', detail: `REJECTED (status 0x${a[1].toString(16)}) — the account refused these credentials: quota exhausted, suspended, or the session was revoked` };
  } finally {
    try { socket.destroy(); } catch { /* ignore */ }
  }
}

async function probeHttp(proxy, timeoutMs) {
  const socket = net.connect({ host: proxy.host, port: proxy.port });
  try {
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('tcp timeout')), timeoutMs);
      socket.once('connect', () => { clearTimeout(t); resolve(); });
      socket.once('error', (e) => { clearTimeout(t); reject(e); });
    });
    const auth = Buffer.from(`${proxy.username || ''}:${proxy.password || ''}`, 'utf8').toString('base64');
    socket.write(`CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\nProxy-Authorization: Basic ${auth}\r\n\r\n`);
    const head = await readN(socket, 12, timeoutMs); // "HTTP/1.1 403" is 12 bytes
    const line = head.toString('latin1');
    const code = (line.match(/\s(\d{3})\s?/) || [])[1];
    if (code === '407') return { ok: false, stage: 'http-connect', detail: 'REJECTED (407 Proxy Authentication Required) — the account refused these credentials' };
    if (code === '403') return { ok: false, stage: 'http-connect', detail: 'REJECTED (403 Forbidden) — account blocked or out of quota' };
    if (code && code[0] === '2') return { ok: true, stage: 'ok', detail: `CONNECT ${code}` };
    return { ok: false, stage: 'http-connect', detail: `unexpected CONNECT status ${code || line.slice(0, 24)}` };
  } finally {
    try { socket.destroy(); } catch { /* ignore */ }
  }
}

async function probe(proxy, timeoutMs = 8000) {
  if (!proxy || !proxy.host || !proxy.port) return { ok: true, stage: 'ok', detail: 'no proxy' };
  const kind = String(proxy.protocol || 'socks5').replace(/:.*$/, '');
  try {
    return kind === 'http' || kind === 'https' ? await probeHttp(proxy, timeoutMs) : await probeSocks5(proxy, timeoutMs);
  } catch (e) {
    return { ok: false, stage: 'tcp', detail: `${e.message} (${proxy.host}:${proxy.port})` };
  }
}

module.exports = { probe };
