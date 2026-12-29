'use strict';
/*
 * lib/tls-pipe.js — curl-impersonate TLS pipe + ws-lib transport (v3.4.1).
 *
 * WHY THIS FILE EXISTS (live-measured 2026-12-21):
 * curl's native WS mode (CONNECT_ONLY=2, lib/tls-transport.js) dials with a
 * REDUCED ClientHello — cipher-suite hash dea800f94266 instead of real
 * Chrome's 8daaf6152771, and ALPN "http/1.1" only instead of "h2,http/1.1".
 * No browser emits that ClientHello, and every IP class (this sandbox's DC IP
 * + 9 user proxies, mixed reputations) received the identical verdict with
 * it: full 7A→7B/e2/7d/e5/7e flow, then 1002 "Invalid session" ~300ms after
 * the 7e — a content/classification rejection, not an IP verdict.
 *
 * FIX: split the layers.
 *   TLS  — curl dials https://host:port with CONNECT_ONLY=1: the FULL
 *          HTTPS-mode ClientHello of the impersonated browser build
 *          (tls.peet.ws-verified real-Chrome JA4 t13d1516h2_8daaf6152771_…,
 *          ALPN h2,http/1.1, full cipher list). Through the user's proxies.
 *   WS   — Node's battle-tested `ws` library speaks the WebSocket protocol
 *          OVER that TLS pipe (http.Agent.createConnection → curl duplex):
 *          same upgrade headers, permessage-deflate, close-code semantics
 *          as the v3.4.0 direct transport.
 *
 * So the wire finally looks like: real-Chrome ClientHello + real-Chrome WS
 * upgrade headers + the repo's byte-exact game frames.
 */

const http = require('http');
const { Duplex } = require('stream');
require('./impers-cache'); // pin IMPER_CACHE_DIR to the vendored bundle before impers loads

let _imp = null;
async function impers() { if (!_imp) _imp = await import('impers'); return _imp; }

// our own FFI declarations on the SAME libcurl-impersonate library impers
// loads (koffi is impers' own dependency; resolveLibcurlPath is a public
// export — it resolves the cached libcurl-impersonate .so impers downloaded)
let _ffi = null;
async function ffi() {
  if (_ffi) return _ffi;
  const m = await impers();
  await m.isUsingImpersonate();
  const libPath = await m.resolveLibcurlPath();
  if (!/impersonate/.test(libPath)) throw new Error(`libcurl-impersonate NOT loaded (got ${libPath}) — impersonation would fail`);
  const koffi = require('koffi');
  const lib = koffi.load(libPath);
  _ffi = {
    koffi,
    perform: lib.func('int curl_easy_perform(void*)'),
    recv: lib.func('int curl_easy_recv(void*, void*, size_t, size_t*)'),
    send: lib.func('int curl_easy_send(void*, const void*, size_t, size_t*)'),
    CURLE_AGAIN: 81, // CURLE_AGAIN — would block, no data yet (NOT 11)
  };
  return _ffi;
}

const CURL_ERR = {
  3: 'URL malformed', 5: "couldn't resolve proxy", 6: "couldn't resolve host",
  7: "couldn't connect (proxy refused / target unreachable)", 28: 'operation timed out',
  35: 'TLS/SSL connect error', 56: 'recv error', 60: 'SSL cert problem', 75: 'proxy error',
  97: 'proxy rejected the request (missing/bad user:pass? wrong protocol?)',
};
function curlErr(code) { return CURL_ERR[code] ? `curl:${code} ${CURL_ERR[code]}` : `curl:${code}`; }

// proxy {host,port,username,password} + kind -> libcurl proxy URL
function proxyUrl(p, kind) {
  const auth = p.username ? `${encodeURIComponent(p.username)}:${encodeURIComponent(p.password || '')}@` : '';
  return `${kind === 'socks5' ? 'socks5h' : kind}://${auth}${p.host}:${p.port}`;
}

/*
 * CurlPipe — the established TLS connection as a Node Duplex.
 * _write → curl_easy_send (TLS-encrypted on the wire)
 * _read  → poll curl_easy_recv every ~10ms (CURLE_AGAIN = no data yet)
 */
class CurlPipe extends Duplex {
  constructor(curl, f, log) {
    super({ highWaterMark: 1 << 20 });
    this._curl = curl;
    this._f = f;
    this._log = log || (() => {});
    this._h = curl.getHandle();
    this._poll = null;
    this._dead = null;
    this._recvBuf = Buffer.allocUnsafe(1 << 16);
    // net.Socket-ish shims http.Agent/ClientRequest expect on a connection
    this.connecting = false;
    this.remoteAddress = '';
    this.remotePort = 0;
  }

  // no-op socket API (timeouts are enforced by ws' handshakeTimeout +
  // CONNECTTIMEOUT in curl; we just need the methods to exist)
  setTimeout() { return this; }
  setNoDelay() { return this; }
  setKeepAlive() { return this; }
  ref() { return this; }
  unref() { return this; }
  destroySoon() { this.destroy(); }

  _read() {
    if (!this._poll && !this._dead) this._pollLoop();
  }

  _pollLoop() {
    if (this._dead) return;
    let code;
    try {
      const n = new BigUint64Array(1);
      code = this._f.recv(this._h, this._recvBuf, this._recvBuf.length, n);
      if (code === 0) {
        const got = Number(n[0]);
        if (got > 0 && !this.push(this._recvBuf.subarray(0, got))) return; // buffer full → wait for _read
        this._poll = setTimeout(() => this._pollLoop(), 0); // drain more
        return;
      }
    } catch (e) { this._onDead(e); return; }
    if (code === this._f.CURLE_AGAIN) { this._poll = setTimeout(() => this._pollLoop(), 10); return; }
    this._onDead(new Error(curlErr(code)));
  }

  _write(chunk, _enc, cb) {
    if (this._dead) return cb(this._dead);
    try {
      const n = new BigUint64Array(1);
      const code = this._f.send(this._h, chunk, chunk.length, n);
      if (code === 0) return cb();
      if (code === this._f.CURLE_AGAIN) return setTimeout(() => this._write(chunk, _enc, cb), 20);
      return cb(new Error(curlErr(code)));
    } catch (e) { return cb(e); }
  }

  _onDead(err) {
    if (this._dead) return;
    this._dead = err;
    if (this._poll) { clearTimeout(this._poll); this._poll = null; }
    // reading past the end (EOF) closes the pipe cleanly; real errors surface
    if (!this._writableEnded) this.emit('error', err);
    this.push(null);
  }

  _destroy(err, cb) {
    this._dead = this._dead || err || new Error('destroyed');
    if (this._poll) { clearTimeout(this._poll); this._poll = null; }
    try { this._curl.cleanup(); } catch { /* ignore */ }
    cb(err);
  }
}

/*
 * connectPipe(opts) — establish the impersonated TLS connection and return
 * an http.Agent that hands it to the `ws` library (ws:// URL — the TLS is
 * already done; ws speaks plaintext WebSocket over the pipe).
 *   opts: { url (wss://game/), profile {target,ua}, proxy, proxyKind,
 *           verify, connectTimeoutSec, log }
 * Returns { ok, agent, curl, err }.
 */
async function connectPipe(opts) {
  const o = opts || {};
  const log = o.log || (() => {});
  let m;
  try { m = await impers(); } catch (e) { return { ok: false, err: `impers import failed: ${e.message}` }; }
  let f;
  try { f = await ffi(); } catch (e) { return { ok: false, err: `libcurl FFI failed: ${e.message}` }; }

  const profile = o.profile;
  if (!profile || !profile.target) return { ok: false, err: 'no TLS profile' };

  const u = new URL(String(o.url).replace(/^wss:/i, 'https:').replace(/^ws:/i, 'http:'));
  const curl = new m.Curl();
  try {
    curl.setOpt(m.CurlOpt.URL, `https://${u.host}${u.pathname || '/'}`);
    curl.setOpt(m.CurlOpt.CONNECT_ONLY, 1); // TLS only — the WS layer is ours
    curl.setOpt(m.CurlOpt.NOSIGNAL, 1);
    curl.setOpt(m.CurlOpt.CONNECTTIMEOUT, o.connectTimeoutSec || 15);
    const rc = curl.impersonate(profile.target, false); // 0 = our own headers
    if (rc !== 0 && rc !== undefined) return { ok: false, err: `impersonate(${profile.target}) failed rc=${rc}` };
    if (o.proxy) curl.setOpt(m.CurlOpt.PROXY, proxyUrl(o.proxy, o.proxyKind || 'http'));
    if (o.verify === false) { curl.setOpt(m.CurlOpt.SSL_VERIFYPEER, 0); curl.setOpt(m.CurlOpt.SSL_VERIFYHOST, 0); }
  } catch (e) {
    try { curl.cleanup(); } catch { /* ignore */ }
    return { ok: false, err: e.message };
  }

  // connect on a koffi worker thread (never blocks the event loop)
  const code = await new Promise((resolve) => {
    f.perform.async(curl.getHandle(), (err, c) => resolve(err ? -1 : c));
  });
  if (code !== 0) {
    try { curl.cleanup(); } catch { /* ignore */ }
    return { ok: false, err: `TLS dial failed: ${curlErr(code)}` };
  }

  const pipe = new CurlPipe(curl, f, log);
  // agent that yields the pipe to the ws library
  const agent = new http.Agent({ keepAlive: false });
  agent.createConnection = (_opts, cb) => { cb(null, pipe); };
  return { ok: true, agent, curl, pipe };
}

module.exports = { connectPipe, CurlPipe, proxyUrl, curlErr };
