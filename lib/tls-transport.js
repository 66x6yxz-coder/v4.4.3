'use strict';
/*
 * lib/tls-transport.js — impersonated-TLS WebSocket transport (v3.4.1).
 *
 * Wall B (the 1.1s kick) evidence: byte-exact frames through a REAL browser
 * socket survived 29+s, the same frames from Node/OpenSSL died at ~1.1s — the
 * surviving variable is the TLS ClientHello. Node's OpenSSL cannot produce a
 * Chrome ClientHello (extension order, GREASE, sigalgs, ALPS are fixed by the
 * OpenSSL build), so this transport dials through libcurl-impersonate via the
 * `impers` npm package:
 *
 *   · TLS: curl_easy_impersonate(handle, "chrome116"…"chrome136"/edge, 0) —
 *     per-CONNECTION browser-real ClientHello (JA3/JA4) chosen per proxy
 *     (lib/tls-profiles.js), stable per proxy across restarts.
 *   · Proxy: libcurl native socks5h:// / http:// with user:pass — same
 *     CONNECT semantics as the old agents, one proxy per bot.
 *   · WS: libcurl's native WS (CONNECT_ONLY=2): upgrade headers we set
 *     ourselves (golden-paste set: UA/Origin/Accept-Language/Sec-GPC/…),
 *     permessage-deflate ON (Chrome always offers it).
 *   · Everything above the socket (protocol brain, crypto, fp.js, donors)
 *     is UNCHANGED — this class only replaces the `ws` library socket.
 *
 * Debug guarantee (per connection): connectTLS() logs the TLS profile and its
 * UA, the proxy, and the exact JA3/JA4 the network saw (tools/tls-check.js /
 * tools/tls-echo.js verify those live), so "TLS layer ↔ app layer identity"
 * can be checked on every dial:
 *   TLS  : impersonate=chrome124 → UA Chrome/124.0.0.0 Win64
 *   APP  : WS header UA = Chrome/124.0.0.0 Win64, 7d pf="Win32",
 *          wg="v:Brave|r:Brave", css="webkit" (Chromium constants)
 *   → consistent by construction (Brave is Chromium; its UA carries the
 *     same Chrome major; the 7d ua field is the 65-char prefix that is
 *     IDENTICAL across Chrome majors — version digits sit past position 65).
 */

const { EventEmitter } = require('events');
require('./impers-cache'); // pin IMPER_CACHE_DIR to the vendored bundle before impers loads

// impers is ESM with a top-level-async libcurl-impersonate loader — dynamic
// import, cached. All later calls are synchronous FFI.
let _impersPromise = null;
function impers() {
  if (!_impersPromise) _impersPromise = import('impers');
  return _impersPromise;
}

// libcurl error codes worth naming (CurlCode from impers)
const CURL_ERR = {
  3: 'URL malformed',
  5: "couldn't resolve proxy",
  6: "couldn't resolve host",
  7: "couldn't connect (proxy refused / target unreachable)",
  28: 'operation timed out',
  35: 'TLS/SSL connect error',
  47: 'too many redirects',
  55: 'send failed',
  56: 'receive error',
  60: 'SSL cert problem',
  75: 'proxy error',
  90: 'proxy handshake error',
  // 97 = CURLE_PROXY: the proxy ITSELF answered with an error — before any TLS.
  // Seen in the wild (2026-12-22): credential-less "host:port" line against an
  // auth-required gateway → SOCKS5 method negotiation rejected in ~150ms.
  // Fix: paste the provider's protocol://user:pass@host:port line (or enable
  // IP-whitelist auth in the dashboard). If it persists on a socks5:// line,
  // the port may be HTTP-only — try http://user:pass@host:port.
  97: 'proxy rejected the request (missing/bad user:pass? wrong protocol? upstream refused?)',
};

function curlErr(code) {
  return CURL_ERR[code] ? `curl:${code} ${CURL_ERR[code]}` : `curl:${code}`;
}

// proxy {host,port,username,password,protocol} + kind -> libcurl proxy URL
function proxyUrl(p, kind) {
  const auth = p.username ? `${encodeURIComponent(p.username)}:${encodeURIComponent(p.password || '')}@` : '';
  const proto = kind === 'socks5' ? 'socks5h' : kind; // socks5h = proxy-side DNS
  return `${proto}://${auth}${p.host}:${p.port}`;
}

/*
 * ImpersSocket — EventEmitter with the exact surface lib/bot.js uses from the
 * `ws` library: on('open'|'message'|'close'|'error'), readyState, send(buf),
 * terminate(), removeAllListeners(). Binary frames in/out, close code+reason.
 */
class ImpersSocket extends EventEmitter {
  constructor(raw, log) {
    super();
    this._raw = raw;
    this._log = log || (() => {});
    this._stopped = false;
    this.readyState = 0; // CONNECTING
    this._recvLoop = null;
  }

  static get OPEN() { return 1; }
  static get CLOSED() { return 3; }

  _markOpen() {
    this.readyState = 1;
    this.emit('open');
    this._recvLoop = this._startRecvLoop();
  }

  // called by the OWNER after wiring listeners (open must never be emitted
  // before 'message'/'close' handlers exist — the game kicks fast)
  start() {
    if (this.readyState !== 1) this._markOpen();
  }

  _startRecvLoop() {
    const raw = this._raw;
    (async () => {
      while (!this._stopped && !raw.closed) {
        try {
          const msg = await raw.recv();
          if (this._stopped) break;
          if (msg && (msg.type === 'binary' || msg.type === 'text')) {
            this.emit('message', msg.data);
          }
        } catch (e) {
          if (this._stopped) break;
          const isClosed = e && (e.name === 'WebSocketClosed' || e.closeCode != null);
          const code = isClosed ? e.closeCode : 1006;
          const reason = isClosed ? (e.closeReason || '') : (e && e.message) || '';
          this.readyState = 3;
          this.emit('close', code, String(reason));
          break;
        }
      }
    })();
  }

  // fire-and-forget: curl_ws_send is a synchronous FFI call, order preserved
  send(buf) {
    if (this.readyState !== 1) throw new Error('socket not open');
    this._raw.send(Buffer.from(buf)).catch((e) => {
      if (!this._stopped && this.readyState === 1) this.emit('error', new Error(e.message || 'send failed'));
    });
  }

  // server close frames carry the diagnostic (1008 auth verdict / 1013 rate
  // limit): unwrap impers' WebSocketClosed into (code, reason)

  async close(code = 1000, reason = '') {
    this._stopped = true;
    this.readyState = 3;
    try { await this._raw.close(code, reason); } catch { /* already gone */ }
  }

  terminate() {
    this._stopped = true;
    this.readyState = 3;
    try { this._raw.curl.cleanup(); } catch { /* ignore */ }
  }
}

/*
 * connectTLS(opts) — open ONE impersonated WSS connection.
 *   opts.url       wss://host:port/
 *   opts.profile   { target, ua } from lib/tls-profiles.js (required)
 *   opts.proxy     { host, port, username, password } or null (direct)
 *   opts.proxyKind 'socks5' | 'http' (required when proxy set)
 *   opts.headers   plain object of upgrade headers (UA/Origin/…)
 *   opts.timeoutSec connect timeout (default 15)
 *   opts.log       debug logger
 *   opts.verify    false for self-signed test endpoints
 * Returns { ok, ws, err } — never throws. ws is an ImpersSocket.
 */
async function connectTLS(opts) {
  const o = opts || {};
  const log = o.log || (() => {});
  let m;
  try { m = await impers(); } catch (e) { return { ok: false, err: `impers import failed: ${e.message}` }; }
  try { await m.isUsingImpersonate(); } catch (e) { return { ok: false, err: `libcurl-impersonate load failed: ${e.message}` }; }

  const profile = o.profile;
  if (!profile || !profile.target) return { ok: false, err: 'no TLS profile' };

  let raw;
  try {
    raw = new m.AsyncWebSocket(o.url, {
      headers: o.headers || {},
      perMessageDeflate: true, // Chrome always offers it on WS upgrades
      timeout: o.timeoutSec || 15,
    });
  } catch (e) {
    return { ok: false, err: `WS init failed: ${e.message}` };
  }

  try {
    // TLS impersonation — 0 = we supply our own headers (curl's default UA
    // for its targets is a macOS one; ours must match the Win64 7d identity)
    const rc = raw.curl.impersonate(profile.target, false);
    if (rc !== 0 && rc !== undefined) return { ok: false, err: `impersonate(${profile.target}) failed rc=${rc}` };
  } catch (e) {
    return { ok: false, err: `impersonate(${profile.target}) failed: ${e.message}` };
  }

  if (o.proxy) {
    try {
      raw.curl.setOpt(m.CurlOpt.PROXY, proxyUrl(o.proxy, o.proxyKind || 'http'));
    } catch (e) {
      return { ok: false, err: `proxy opt failed: ${e.message}` };
    }
  }
  if (o.verify === false) {
    try { raw.curl.setOpt(m.CurlOpt.SSL_VERIFYPEER, 0); raw.curl.setOpt(m.CurlOpt.SSL_VERIFYHOST, 0); } catch { /* ignore */ }
  }

  try {
    await raw.performConnect();
  } catch (e) {
    try { raw.curl.cleanup(); } catch { /* ignore */ }
    const msg = (e && e.message) || String(e);
    const mm = /code (\d+)/.exec(msg);
    return { ok: false, err: mm ? curlErr(parseInt(mm[1], 10)) : msg };
  }

  const ws = new ImpersSocket(raw, log);
  // NOTE: not started — the caller wires on('open'/'message'/'close') first,
  // then calls ws.start() (emit order guarantee: open always after wiring)
  return { ok: true, ws };
}

module.exports = { connectTLS, ImpersSocket, proxyUrl, curlErr };
