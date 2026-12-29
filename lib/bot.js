'use strict';
/*
 * lib/bot.js — one gota.io bot connection.
 *
 * Lifecycle:
 *   idle -> connecting -> challenge(7A) -> authed(7B/e2/7d sent)
 *        -> spawned (live bots: first 0x02)   | observing (hold bots: 01 join)
 *        -> dead -> (manager respawns it)
 *
 * Login handshake — replays the live client TIMING exactly. Two captures:
 * spectate join 2026-12-16 03:26 (wss://213-245-254-51-ip.gota.io:1505) and
 * the PLAY join 2026-12-16 18:33 (wss://212-245-254-51-ip.gota.io:1502,
 * healthy session, stayed alive the whole capture):
 *   on open   -> TX f0 05 (hello) + 47 (ping) + join packet, SAME TICK:
 *                  play mode:  TX 00 + name
 *                  hold mode: TX 01 (spectate)
 *   +3ms      -> TX 10 mouse starts (PRE-AUTH, camera rest near map center,
 *                keeps flowing at ~25Hz while the user moves — the play
 *                client is NEVER silent between join and spawn)
 *   on 7A     -> TX 7B (VM answer) and TX e2 (version-proof) SAME TICK,
 *                then TX 7d (+5..15ms) — fingerprint with salt=t3 of THIS 7A
 *   IN 47     -> auth ack: TX e5 immediately (+1ms in the capture)
 *   IN 44     -> pid frame. ALL-ZERO IS NORMAL: the healthy 18:33 browser
 *                session got 44 00*9 too and stayed connected — v3.2's
 *                "denied at auth" reading of that byte pattern was wrong.
 *   first 02  -> world started: TX d9 (rename confirm, +8..20ms — the frame
 *                the v3.2 bot never sent), then TX 7e (+80..150ms) — s =
 *                base36(fnv1a32(mx)), matching the 7d we just sent
 *   IN 7c     -> TX 68 96 00 (~+10ms)
 *   periodic  -> TX 47 ping (default 25s); 0x10 mouse is event-driven
 *
 * Crypto is byte-perfect against all three live captures (7B answer, e2
 * digest, 7d salt, 7e s-field all reproduce exactly — incl. the 18:33
 * challenge). What the 18:33 capture added: the d9 post-spawn frame and
 * the pre-auth mouse stream — both below.
 *
 * joinMode (config):
 *   hold (v3.4.0 DEFAULT — "connect-only"): 01 at connect (spectate), full
 *         crypto handshake (7A→7B/e2/7d/e5→7e→7c→68) — then the bot SITS as
 *         a spectator; spawn() sends 00+name on command (the userscript's
 *         SPAWN button / live-slider). The 2026-12-16 03:26 spectate capture
 *         proves the real client does exactly this at the menu; the LATE
 *         00+name join is still the experiment — the server may or may not
 *         acknowledge it (5s timeout logged, bot stays spectating if not)
 *   instant: 00+name at connect — the proven live-client PLAY flow
 *   auth: no join packet at all until spawn()
 */

const { EventEmitter } = require('events');
const fs = require('fs');
const WebSocket = require('ws');
const { SocksProxyAgent } = require('socks-proxy-agent');
const { HttpsProxyAgent } = require('https-proxy-agent');

const { parse7A, solve7B, build7BFrame, e2Digest, buildE2Frame, build7DFrame, hex32 } = require('./crypto');
const P = require('./packets');
const { getOrCreateIdentity, buildSessionFingerprint, botName, botUserAgent } = require('./fp');

const randInt = ([lo, hi]) => lo + Math.floor(Math.random() * (hi - lo + 1));

class Bot extends EventEmitter {
  constructor(opts) {
    super();
    this.id = opts.id;
    this.gameUrl = opts.gameUrl;
    this.origin = opts.origin || null;
    this.userAgent = opts.userAgent;
    this.proxy = opts.proxy || null;        // {host, port, username, password, protocol}
    this.profile = opts.profile || 'camlan';
    this.stdKeys = opts.stdKeys || null;
    this.cfg = opts.cfg || {};
    this.joinMode = opts.joinMode === 'hold' ? 'hold' : (opts.joinMode === 'auth' ? 'auth' : 'instant');
    this.transport = opts.transport === 'tunnel' ? 'tunnel' : (opts.transport === 'utls' ? 'utls' : 'direct');
    this.tlsProfile = opts.tlsProfile || null; // utls: { target, ua } from lib/tls-profiles.js
    this.hubTransport = opts.hubTransport || null; // hub tunnel relay (tunnel mode)
    this.logFn = opts.log || (() => {});
    this.verbose = !!(this.cfg.verbose || this.cfg.testMode);

    this.name = botName(this.id, this.cfg);
    this.identity = getOrCreateIdentity(this.id, this.cfg); // stable per-bot "machine" (persisted in identities.json across restarts)
    this.clonedIdentity = false; // true once a challenge is answered with a DONOR fingerprint (v4.0.1)
    this.ws = null;
    this.state = 'idle';
    this.mouse = null;           // last known player mouse {x, y}
    this.lastUserMouseAt = 0;     // when the hub last relayed the master's mouse
    this.anchor = null;          // wander center (master's last target, or spawn)

    this.lastSentTarget = null;   // last 0x10 target we actually transmitted
    this.lastMouseSendAt = 0;
    this.spawnedAt = 0;           // when we entered the world (backoff metric)
    this.lastLifeMs = 0;          // v4.3.3: life length of the PREVIOUS life — the
                                  // rejoin paths zero spawnedAt BEFORE the rejoin
                                  // verdict, so a bot that lived 312s through a
                                  // full round would look 0ms-dead to the exit
                                  // registry when the same-socket rejoin is not
                                  // ACKed (real servers ALWAYS force a fresh
                                  // dial after a reset). 3 resets = 3 strikes =
                                  // burned pool in ~15 min (the Sedulous run).
    this.feedHeld = false;
    this.lastWorld = 0;
    this._worldSeen = false;      // per-connection: first 0x02 of THIS life
    this._spawnRequested = false; // hold mode: user asked to spawn
    this._spawnWanted = false;    // spawn asked before auth completed
    this.autoSpawn = false;       // manager: respawn under the live-slider limit
    this._7dSent = false;
    this._e5Sent = false;
    this._e5Pending = false;
    this._7eSent = false;
    this._68Sent = false;
    this._firstPingAt = 0;
    this._pingRttMs = 0;
    this._connectRttMs = 0;
    this._dialedAt = 0;
    this.stats = { framesRx: 0, worldRx: 0, splits: 0, deaths: 0, connects: 0 };
    this.timers = [];
    // ---- same-socket cell respawn (v3.3.6) ----
    // captured live 2026-12-17 09:01:36 (the browser rejoined mid-session on
    // the SAME socket): dead -> TX 00+name -> first 0x02 -> TX d9+name.
    // NO new 7A/7B/7d/7e — the session stays valid across cell deaths.
    this._deathsThisSocket = 0;
    this._cellBackoffMs = 0;
    this._cellRespawnTimer = null;
    this._rejoining = false;
    this._rejoinSent = false;
    this._protoQueue = [];
    this._connectProto = null;
  }

  // every bot line carries connect-relative timing (capture-style): the
  // hub adds the wall clock, this adds "+123ms" since THIS dial — together
  // they answer "how long between the 02 and the kick?"
  _relMs() { return this._dialedAt ? Math.max(0, Date.now() - this._dialedAt) : 0; }

  // v4.3.3: the honest in-game signal. state 'spawned' alone has LIED before
  // (the panel showed "1-3 connected" while nothing appeared in the world):
  // 'spawned' only means "first 0x02 after our join arrived" — a ghosted or
  // swept session can sit there with NO 7c confirm and a dead world stream.
  // Truly in-game = spawned AND the server confirmed our fingerprint (7c
  // seen) AND the world stream is alive (a frame in the last 3s; the stream
  // runs ~25Hz, so 3s of silence = we are not in any world).
  inWorld() {
    // v4.4.3: _7cSeenEver (per-SOCKET, survives same-socket cell respawns and
    // round-reset rejoins) — Underworld's current build does NOT re-challenge
    // a same-socket rejoin, so the per-round _7cSeen reset left rejoined bots
    // "in-game=false" forever even while alive and streaming (live 01:11-01:15).
    return this.state === 'spawned' && !!(this._7cSeenEver || this._7cSeen) && (Date.now() - this.lastWorld) < 3000;
  }

  log(msg) {
    this.emit('log', `[B${this.id} +${this._relMs()}ms] ${msg}`);
  }

  dlog(msg) { // debug-only line (verbose/test mode)
    if (this.verbose) this.log(msg);
  }

  // ---------------------------------------------------------------- dial
  start() {
    this.stopping = false;
    this.state = 'connecting';
    this.stats.connects++;
    this._worldSeen = false;
    this.spawnedAt = 0; // stale lifetimes must not count as "lived" on a new dial
    this._7dSent = this._e5Sent = this._e5Pending = false;
    this._7eSent = this._68Sent = this._7cSeen = false;
    this._7cSeenEver = false; // per-SOCKET confirm (v4.4.3): cleared only on a NEW dial, never on cell respawn — see inWorld()
    this._noWorldGuard = false; // v4.4.3: the zombie-guard arms once per DIAL — miss this and a reused Bot object never re-arms (the exact bug the _challengeAnswered comment below warns about)
    this._firstPingAt = 0;   // v3.4.7: e5 RTT feed resets per dial too
    this._pingRttMs = 0;
    // v3.4.5: CRITICAL — the per-dial reset missed this flag. The manager
    // reuses the Bot object across respawns; without the reset the second
    // dial's 7A was ignored (guard: idempotent by flag) and every respawned
    // bot died the unanswered-challenge death again.
    this._challengeAnswered = false;
    this._spawnRequested = false;
    this._spawnWanted = false;
    this._lastDialErr = null; // v4.2.1: last transport error (shown on connect-failed)
    if (!this.proxy) {
      this._protoQueue = ['direct'];
    } else {
      // v3.4.0: proxies.txt can carry any kind — map the protocol to the exact
      // transport. 'auto' (bare host:port lines) still tries socks5 → http.
      const p = (this.proxy.protocol || 'auto').toLowerCase();
      if (p === 'socks5' || p === 'socks5h') this._protoQueue = ['socks5'];
      else if (p === 'socks4' || p === 'socks4a') this._protoQueue = [p];
      else if (p === 'http') this._protoQueue = ['http'];
      else if (p === 'https') this._protoQueue = ['https'];
      else this._protoQueue = ['socks5', 'http'];
    }
    this._dialNext();
  }

  _dialNext() {
    // tunnel mode: the browser owns the socket — no transports to try here
    if (this.transport === 'tunnel') { this._dial('tunnel'); return; }
    const proto = this._protoQueue.shift();
    if (!proto) {
      this.state = 'dead';
      // v4.2.1: curl:35 during the CONNECT tunnel = the ORIGIN refused this
      // exit's TLS handshake (the proxy itself answered fine — both ports
      // tunneled). That is an exit-IP verdict, not a proxy-account problem:
      // classify it so the registry strikes the EXIT (preauth) instead of
      // cooling the gateway. 2026-12-26 user run: B1 dkxepvf6iq exit
      // 83.135.11.222 failed in 546ms on BOTH the http:8989 and socks:1080
      // transports with curl:35 while yf7ypcxxia passed both — the IP is
      // flagged at gota's edge, nothing else.
      const tlsRefused = /curl:(35|16)\b/.test(String(this._lastDialErr || ''));
      const reason = tlsRefused ? 'connect-failed-tls' : 'connect-failed';
      if (tlsRefused) {
        this.log(`connect failed — the game origin REFUSED this exit's TLS handshake (curl:35 via ${this.proxy ? `${this.proxy.host}:${this.proxy.port}` : 'direct'}). The proxy account is fine; the exit IP is flagged. The registry will strike this exit and rotate.`);
      } else {
        this.log(`connect failed via all transports (${this.proxy ? `${this.proxy.host}:${this.proxy.port}` : 'direct'})${this._lastDialErr ? ` — last error: ${this._lastDialErr}` : ''}`);
      }
      this.emit('dead', this, reason);
      return;
    }
    this._connectProto = proto;
    this._dial(proto);
  }

  _dial(proto) {
    // browser tunnel: perfect Chrome TLS + upgrade headers + cookies by
    // construction — the 2026-12-16 test showed the server flags our
    // Node socket AT CONNECT (zero 0x44 pid before the challenge)
    if (proto === 'tunnel') {
      if (!this.hubTransport) {
        this.state = 'dead';
        this.log('transport=tunnel but no hub connection — cannot dial');
        this.emit('dead', this, 'no-tunnel');
        return;
      }
      const { TunnelSocket } = require('./tunnel');
      this._dialedAt = Date.now();
      // v3.4.6: tunnel dials used to be INVISIBLE (no log line until open) —
      // a lost tn-open looked like a hung hub. Log the dial like every
      // other transport.
      this.log(`dialing ${this.gameUrl} via browser tunnel (tn-open #${this.id}) — the userscript page owns the socket`);
      const ws = new TunnelSocket(this.id, this.gameUrl, this.hubTransport);
      this.ws = ws;
      this._wireSocket(ws);
      return;
    }
    // utls transport (v3.4.1): every dial goes through libcurl-impersonate —
    // per-proxy browser-real ClientHello, same protocol brain above it.
    // `proto` here is the PROXY KIND (socks5|http) or 'direct'.
    if (this.transport === 'utls') { this._dialUTLS(proto); return; }
    let agent = null;
    const p = this.proxy;
    try {
      if ((proto === 'socks5' || proto === 'socks5h' || proto === 'socks4' || proto === 'socks4a') && p) {
        const auth = p.username ? `${encodeURIComponent(p.username)}:${encodeURIComponent(p.password)}@` : '';
        agent = new SocksProxyAgent(`${proto}://${auth}${p.host}:${p.port}`, { timeout: 15000 });
      } else if ((proto === 'http' || proto === 'https') && p) {
        const auth = p.username ? `${encodeURIComponent(p.username)}:${encodeURIComponent(p.password)}@` : '';
        agent = new HttpsProxyAgent(`${proto}://${auth}${p.host}:${p.port}`, { timeout: 15000 });
      }
    } catch (e) {
      this.log(`agent build failed (${proto}): ${e.message}`);
      this._dialNext();
      return;
    }

    const headers = { 'User-Agent': this.userAgent };
    if (this.origin) headers['Origin'] = this.origin;
    // v4.0.2 cookie replay (plain transport): same rule as _dialUTLS — an
    // exit with a warm-browser cf_clearance record gets the browser's exact
    // Cookie + UA on the upgrade (the golden paste shows both on the wire)
    try {
      const rec = require('./cookies').forProxy(this.proxy);
      // same guard as the utls path: a UA that maps to no profile means the
      // jar came from another machine's browser — replaying it breaks the
      // TLS↔UA consistency the server checks
      if (rec && profileForUA(rec.ua)) { headers['Cookie'] = rec.cookie; headers['User-Agent'] = rec.ua; }
      else if (rec) this.dlog('cookie record dropped — UA matches no TLS profile');
    } catch { /* jar unavailable */ }
    // make the HTTP upgrade look like the browser it claims to be — a bare
    // ws-library upgrade (no Sec-Fetch/sec-ch-ua) is an instant bot tell at
    // transports that check, and costs nothing where they don't
    const m = /Chrome\/(\d+)/.exec(this.userAgent || '');
    const major = m ? m[1] : '131';
    headers['Accept-Language'] = 'en-US,en;q=0.9';
    headers['Cache-Control'] = 'no-cache';
    headers['Pragma'] = 'no-cache';
    headers['Sec-Fetch-Dest'] = 'websocket';
    headers['Sec-Fetch-Mode'] = 'websocket';
    headers['Sec-Fetch-Site'] = 'same-site';
    headers['sec-ch-ua'] = `"Chromium";v="${major}", "Not_A Brand";v="24"`;
    headers['sec-ch-ua-mobile'] = '?0';
    headers['sec-ch-ua-platform'] = '"Windows"';

    const wsOpts = {
      headers,
      handshakeTimeout: 15000,
      // Chrome ALWAYS offers permessage-deflate on WS upgrades — a bare
      // upgrade without Sec-WebSocket-Extensions is a transport-level tell
      perMessageDeflate: true,
    };
    if (agent) wsOpts.agent = agent;

    this.dlog(`dialing ${this.gameUrl}${proto !== 'direct' ? ` via ${proto} ${p.host}:${p.port}` : ' (direct)'}`);
    this._dialedAt = Date.now();
    const ws = new WebSocket(this.gameUrl, wsOpts);
    this.ws = ws;
    this._wireSocket(ws);
  }

  _dialUTLS(kind) {
    // one impersonated TLS pipe via lib/tls-pipe.js: curl dials the TLS with
    // the FULL HTTPS-mode Chrome ClientHello (real-Chrome JA4), then Node's
    // `ws` library speaks the WebSocket protocol over it. Identity is
    // two-layer consistent BY CONSTRUCTION: TLS profile ↔ WS UA ↔ 7d Chromium
    // constants (see lib/tls-profiles.js header).
    const { connectPipe } = require('./tls-pipe');
    const { wsHeaders, profileForBot, profileForUA } = require('./tls-profiles');
    let profile = this.tlsProfile || profileForBot(this.id);
    // v4.0.2 cookie replay: an exit warmed by a real browser carries a
    // cf_clearance record (cookie + the warm browser's UA). The browser's
    // mitmproxy golden paste shows Cookie ON the game WS upgrade — the bot
    // replays the pair verbatim, and the ClientHello moves to the Chrome
    // major that matches that UA so all three layers stay consistent.
    let cookieRec = null;
    try { cookieRec = require('./cookies').forProxy(this.proxy); } catch { /* jar unavailable */ }
    // v4.1.2 guard: a record whose UA maps to NO known Chrome profile (a jar
    // written by a different machine's browser) must not be replayed — it would
    // put a UA on the wire that contradicts the ClientHello, which is exactly
    // the "Chrome/?" the user's log showed. Drop the record, keep the dial clean.
    if (cookieRec && !profileForUA(cookieRec.ua)) {
      this.log(`▶ cookie record dropped — its UA (${String(cookieRec.ua).slice(0, 60)}) matches no TLS profile; replaying it would break TLS↔UA consistency`);
      cookieRec = null;
    }
    if (cookieRec && profileForUA(cookieRec.ua)) profile = profileForUA(cookieRec.ua);
    if (cookieRec) {
      const mins = Math.round(cookieRec.ageMs / 60000);
      this.log(`▶ cookie replay: cf_clearance captured ${mins < 1 ? '<1' : mins} min ago${cookieRec.exitIp ? ` (exit ${cookieRec.exitIp})` : ''} — WS upgrade sends the browser's Cookie + UA (Chrome/${(profileForUA(cookieRec.ua) || {}).major || '?'}) like the golden paste`);
    }
    const proxy = kind === 'direct' ? null : this.proxy;
    const major = (profile.ua.match(/Chrome\/(\d+)/) || [])[1] || '?';
    this.dlog(`dialing ${this.gameUrl} via libcurl-impersonate ${profile.target}${proxy ? ` over ${kind} ${proxy.host}:${proxy.port}` : ' (direct)'}`);
    this._dialedAt = Date.now();
    // curl's WS-mode permessage-deflate was a suspect for the 1002 kicks —
    // with the ws-lib pipe we're back on the battle-tested deflate code; the
    // knob stays for A/B: handshake.wsDeflate:false dials without offering it
    const wsDeflate = (this.cfg.handshake || {}).wsDeflate !== false;
    connectPipe({
      url: this.gameUrl,
      profile,
      proxy,
      proxyKind: kind,
      connectTimeoutSec: 15,
    }).then((res) => {
      if (this.stopping) { if (res.ok) res.pipe.destroy(); return; }
      if (this.ws) { if (res.ok) res.pipe.destroy(); return; } // a newer dial won
      if (!res.ok) {
        // v4.2.1: dial errors used to be dlog-only — in a normal run the bot
        // just said "connect failed via all transports" with NO reason (the
        // user's 2026-12-26 log). Always show the curl error now.
        this._lastDialErr = res.err;
        this.log(`utls/${kind} failed: ${res.err}`);
        this._dialNext();
        return;
      }
      // ws:// — the TLS is already done by curl; ws speaks plaintext WS over
      // the pipe. Host header = the URL's host (the real game host).
      const wsUrl = this.gameUrl.replace(/^wss:/i, 'ws:').replace(/^https:/i, 'http:');
      const hs = wsHeaders(profile, this.origin);
      if (cookieRec) { hs['Cookie'] = cookieRec.cookie; hs['User-Agent'] = cookieRec.ua; }
      const ws = new WebSocket(wsUrl, {
        headers: hs,
        agent: res.agent,
        perMessageDeflate: wsDeflate,
        handshakeTimeout: 15000,
      });
      this.ws = ws;
      this._connectProto = `utls-pipe/${kind}/${profile.target}`;
      // the debug line the whole transport exists for: BOTH layers, one glance
      this.log(`TLS ${profile.target} (Chrome/${major} ClientHello, full cipher set)${proxy ? ` via ${kind} ${proxy.host}:${proxy.port}` : ' (direct)'} — WS UA Chrome/${major} · 7d pf=Win32 wg=v:Brave css=webkit — TLS↔APP identity consistent ✓`);
      this._wireSocket(ws);
    }).catch((e) => {
      if (this.stopping) return;
      this._lastDialErr = e.message;
      this.log(`utls/${kind} exception: ${e.message}`);
      this._dialNext();
    });
  }

  _wireSocket(ws) {
    // stale-socket guards: only react to events from the CURRENT socket
    ws.on('open', () => { if (this.ws === ws) this._onOpen(); });
    ws.on('message', (data) => { if (this.ws === ws) this._onFrame(Buffer.from(data)); });
    ws.on('close', (code, reason) => { if (this.ws === ws) this._onClose(code, reason && reason.toString()); });
    ws.on('error', (err) => { if (this.ws === ws) this._onError(err); });
  }

  _onOpen() {
    if (this.stopping) return;
    this.state = 'challenge';
    this._connectRttMs = Math.max(1, Date.now() - this._dialedAt);
    this.log(`connected to ${this.gameUrl}${this.transport === 'tunnel' ? ' via browser-tunnel' : (this._connectProto !== 'direct' ? ` via ${this._connectProto}` : '')} as "${this.name}" (${this.joinMode})`);
    const hs = this.cfg.handshake || {};
    if (hs.sendLegacyHello) {
      this.send(P.legacyHelloPacket(hs.legacyVersionString));
      this.dlog('sent legacy hello (0xFF 06 "Gota.io ...")');
    }
    // live-captured connect burst (2026-12-16: f0 05 + 47 + join, same tick)
    if (hs.sendClientHello !== false) {
      this.send(P.helloPacket());           // f0 05
      this.send(P.pingPacket());            // 47
      // the client stamps dG at open exactly here (bx(): dG = now, sj.Lf3())
      // — the first ◀47 delta against THIS timestamp is e5 byte3 (proven
      // 2026-12-24, see packets.js header)
      this._firstPingAt = Date.now();
    }
    if (this.joinMode === 'hold') {
      this.send(P.spectatePacket());        // 01 — spectate join, spawn comes later
      this.dlog('TX 01 (spectate join, hold mode)');
    } else if (this.joinMode === 'auth') {
      this.dlog('auth-only join mode — no join packet until spawn()');
    } else if (hs.nameAtConnect !== false) {
      this.send(P.namePacket(this.name));   // 00 + name, pre-auth
      this.dlog(`TX 00 join name "${this.name}" (pre-auth)`);
    }
    // 2026-12-21 Firefox captures: spectators (hold) NEVER send 0x10 — the
    // spectate sessions (SpecMouse/SpecNoMouse) send f0 05 + 47 + 01 and then
    // nothing until the handshake. Instant joins send exactly ONE 0x10 at
    // join (the resting cursor near center), then go TX-silent until spawn
    // (your Esc observation showed even a live client goes 0x10-silent at the
    // menu). v3.4.1's continuous pre-auth jitter loop was wrong on both.
    if (hs.preAuthMouse !== false && this.joinMode !== 'hold') this._startPreAuthMouse();
    else if (hs.mouseAtConnect && this.joinMode !== 'hold') { // legacy single-frame knob (tests)
      const first = this.mouse || { x: 0, y: 0 };
      this.send(P.mousePacket(first.x, first.y));
      this.dlog('TX 10 pre-auth camera position');
    }
    const pingMs = hs.pingIntervalMs != null ? hs.pingIntervalMs : 25000;
    if (pingMs) {
      const t = setInterval(() => {
        if (this.ws && this.ws.readyState === WebSocket.OPEN) this.send(P.pingPacket());
      }, pingMs);
      this.timers.push(t); // cleared in _teardown (Node: clearTimeout handles intervals too)
    }
    const t = hs.challengeTimeoutMs || 5000;
    this.timers.push(setTimeout(() => {
      if (this.state === 'challenge') {
        this.log(`no 7A challenge within ${t}ms — see README troubleshooting`);
        this._teardown('challenge-timeout');
        this.state = 'dead';
        this.emit('dead', this, 'challenge-timeout');
      }
    }, t));
  }

  _onError(err) {
    if (this.stopping) return;
    if (this.state === 'connecting' && this._protoQueue.length) {
      this.dlog(`transport ${this._connectProto} failed (${err.message}), falling back`);
      this._dialNext();
      return;
    }
    this.dlog(`ws error: ${err.message}`);
  }

  _onClose(code, reason) {
    if (this.stopping) return;
    if (this.state === 'connecting' && this._protoQueue.length) {
      this.dlog(`transport ${this._connectProto} closed pre-open (${code}), falling back`);
      this._dialNext();
      return;
    }
    const wasAlive = this.state === 'spawned' || this.state === 'authed' || this.state === 'challenge' || this.state === 'observing' || this.state === 'respawning';
    // still in 'challenge' = the 7A never arrived: the server refused the
    // CONNECTION (IP flag / rate limit / empty ack), not our auth frames.
    const hadChallenge = this.state !== 'challenge';
    this._teardown(`closed (${code}${reason ? ` ${reason}` : ''})`);
    if (wasAlive) {
      this.state = 'dead';
      // the close CODE is the diagnosis (keep it in the died line):
      //   1008 'Invalid session' = auth verdict on our frames
      //   1013 'temporarily unavailable' / bare = connection-layer refusal
      const tail = `closed ${code}${reason ? ` '${reason.slice(0, 80)}'` : ''}`;
      if (!hadChallenge) {
        this.emit('dead', this, `no-challenge (${tail})`);
        this.log(`◀ ${tail} — no 7A challenge ever arrived: the server refused this connection BEFORE auth (IP flag / rate limit), not a frame-level rejection`);
      } else {
        this.emit('dead', this, `ws-${tail}`);
      }
    }
  }

  _teardown(why, graceful) {
    for (const t of this.timers) clearTimeout(t);
    this.timers = [];
    if (this.mouseLoop) { clearInterval(this.mouseLoop); this.mouseLoop = null; }
    if (this.preMouseLoop) { clearInterval(this.preMouseLoop); this.preMouseLoop = null; }
    if (this.watchdog) { clearInterval(this.watchdog); this.watchdog = null; }
    if (this.ws) {
      const w = this.ws;
      this.ws = null; // events from this socket are now ignored
      try { w.removeAllListeners(); } catch { /* ignore */ }
      // ws emits 'error' ("closed before established") when aborted mid-connect;
      // with our listeners removed that would crash the hub — re-attach a no-op.
      try { w.on('error', () => {}); } catch { /* ignore */ }
      // v4.0.0 CLEAN DISCONNECT: on user-initiated shutdown (destroy/stop) we
      // send a real WS close frame first — an abrupt TCP drop is its own
      // server-side tell (the 2026-12-17 lessons: a clean browser leave is a
      // normal 1000; a RST mid-session is what a crashed client looks like).
      // Force-terminate after 1500ms no matter what (drain can hang).
      let closed = false;
      try {
        w.on('close', () => { closed = true; });
        if (graceful && w.readyState === WebSocket.OPEN) {
          w.close(1000, 'client-leave');
          const kill = setTimeout(() => { if (!closed) { try { w.terminate(); } catch { /* ignore */ } } }, 1500);
          if (kill.unref) kill.unref();
        } else {
          w.terminate();
        }
      } catch { try { w.terminate(); } catch { /* ignore */ } }
    }
    this.dlog(`torn down (${why})`);
  }

  destroy() {
    this.stopping = true;
    this._teardown('destroy', true); // graceful — clean 1000 close on shutdown
    this.state = 'idle';
  }

  // ---------------------------------------------------------------- frames in
  _onFrame(buf) {
    if (!buf || !buf.length) return;
    this.stats.framesRx++;
    const op = buf[0];
    if (this.verbose) {
      this.dlog(`RX ${P.opName(op)} ${P.hexdump(buf)}`);
    }
    switch (op) {
      case 0x7a: this._onChallenge(buf); break;
      case 0xf0: {
        // f0 00 02 … = spectate world stream. For a LIVE bot that means the
        // cell died. v3.3.6 default: respawn ON THE SAME SOCKET (what the
        // real client does — the captured 09:01:36 rejoin). The old behavior
        // (teardown + full reconnect) is kept behind cellAutoRespawn:false.
        if (this.state === 'spawned') {
          this.stats.deaths++;
          if (this.cfg.cellAutoRespawn === false) {
            this.log('died (0xF0 spectate stream started)');
            this._teardown('death-f0');
            this.state = 'dead';
            this.emit('dead', this, 'died-f0');
          } else {
            this._cellDied();
          }
        } else if (this.state === 'authed') {
          // v3.4.0 hold-mode fix: a spectate stream that starts with 0xF0
          // directly (no 0x02 preview first) is still "the world started" —
          // without this branch the bot sat in 'authed' forever, never sent
          // its 7e and hung half-logged-in. Now it becomes an observer and
          // completes the login like the captured spectate client.
          this.lastWorld = Date.now();
          this._onObserving();
        } else if (this.state === 'observing' || this.state === 'respawning') {
          this.lastWorld = Date.now(); // dead/spectating still streams the world
        }
        break;
      }
      case 0x02: {
        this.lastWorld = Date.now();
        this.stats.worldRx++;
        if (!this._worldSeen) {
          this._worldSeen = true;
          if (this._rejoining) {
            // dead-but-connected: a 0x02 here may be the spectate PREVIEW
            // (2 frames before the stream switches to 0xF0) — only a 0x02
            // AFTER our rejoin 00+name means we exist in the world again
            if (this._rejoinSent) {
              this._rejoining = false;
              this._spawnRequested = true;
              this._onAlive();
            }
          } else if (this._spawnRequested || this.joinMode === 'instant') this._onAlive();
          else this._onObserving();
        }
        break;
      }
      case 0x47: {
        // first 47 after auth = the ack the live client answers with e5.
        // 2026-12-24 (proven from the folded camlan glue — see packets.js):
        // the client stamps dG AT OPEN, sends 47 in the connect burst, and on
        // the ◀47 computes w9.now()-dG — THAT value is e5 byte3 AND the #pPing
        // HUD display. Measure it the same way: open -> first ack. (The old
        // _connectRttMs = dial->open includes DNS+TCP+TLS ≈ 2-3x the real
        // ping and was the wrong metric.)
        if (!this._pingRttMs && this._firstPingAt) {
          this._pingRttMs = Math.max(1, Date.now() - this._firstPingAt);
          this.dlog(`first-ping RTT ${this._pingRttMs}ms (open→ack, e5 byte3 feed)`);
        }
        if (!this._e5Sent && (this.state === 'authed' || this.state === 'spawned' || this.state === 'observing')) {
          if (this._7dSent) this._sendE5();
          else this._e5Pending = true; // ack raced our 7d — send e5 right after it
        }
        this.dlog('RX 47 ping/ack');
        break;
      }
      case 0x7c: {
        // server confirm — capture 1: +169ms after the 7e; capture 2: +36ms.
        // Logged at info level: "7e sent → did the 7c ever arrive?" is the
        // fork between "fingerprint rejected" and "post-confirm kick".
        // v3.4.5: the 68 normally goes out on its own timer ~50-100ms after
        // the 7e (BEFORE this frame, like capture 1) — the send below is only
        // the BACKSTOP for the rare case the 7c beats our timer.
        if (!this._7cSeen) this.log('◀7c server confirm (session accepted this far)');
        this._7cSeen = true;
        this._7cSeenEver = true; // v4.4.3: socket-level confirm — survives cell respawns/rejoins for inWorld() (the "shows connected but nothing in game" bug,
        // reproduced live on Underworld 2026-12-29 00:32: a join that lands
        // during the round-reset window is confirmed with 7c but the server
        // NEVER starts the world stream, and the old no-world safety only
        // armed after a first 0x02 — so the bot sat 'authed' for minutes).
        // If we are confirmed but still have NO world stream 10s later, tear
        // down and let the manager redial into the fresh round.
        if (!this._noWorldGuard) {
          this._noWorldGuard = true;
          this.timers.push(setTimeout(() => {
            if (this.state === 'authed' && this.ws) {
              this.log('7c confirmed but no world stream in 10s (join swallowed by a round reset?) — redialing');
              this._teardown('no-world-after-confirm');
              this.state = 'dead';
              this.emit('dead', this, 'no-world-after-confirm');
            }
          }, 10000));
        }
        if (!this._68Sent && (this.cfg.handshake || {}).send68 !== false) {
          this._68Sent = true;
          const hs68 = this.cfg.handshake || {};
          this.timers.push(setTimeout(() => {
            if (this.ws) { this.send(P.stat68Packet(hs68.stat68Byte)); this.log('▶68 client-stat (7c-raced backstop)'); }
          }, randInt(hs68.stat68DelayMs || [50, 100])));
        }
        break;
      }
      case 0x31: {
        if (this.verbose) {
          const lb = P.parseLeaderboard(buf);
          this.dlog(`leaderboard: ${lb.entries.map((e) => `${e.name}(${e.pid})`).join(', ')}`);
        }
        break;
      }
      case 0x40: {
        // server info: two u16 fields carry world-size candidates ([4:6],
        // [8:10], each duplicated). Take the plausible one (500..30000),
        // preferring the larger — used for believable spawn anchors.
        if (buf.length >= 12) {
          let half = 0;
          for (const off of [8, 4]) {
            const v = buf.readUInt16LE(off);
            if (v > 500 && v < 30000 && v > half) half = v;
          }
          if (half) this.worldHalf = half;
        }
        this.dlog(`RX server-info 0x40 (worldHalf=${this.worldHalf || '?'})`);
        break;
      }
      case 0x44: {
        // pid frame — ALL-ZERO IS NORMAL on this build: the healthy 18:33
        // browser session (played minutes, no kick) received 44 00*9 exactly
        // like our bots do. v3.2 called this "denied at auth"; that reading
        // was wrong and is retired — do not treat it as a verdict.
        this.dlog(`RX pid ${P.hexdump(buf, 16)}`);
        break;
      }
      case 0x45: this.dlog('RX server-info 0x45'); break;
      case 0x15: this.dlog('RX player-info 0x15'); break;
      case 0x46: {
        // system message (UTF-16LE): chat-server status, multibox warnings,
        // and the ROUND CLOCK — "Server resetting in N minutes/seconds"
        // countdowns ending in "Resetting Server..." at the ~5-min round
        // boundary (payload starts 0x52 'R'). See _roundReset for the capture.
        const sysmsg = P.systemText(buf);
        this.dlog(`RX system 0x46 "${sysmsg}"`);
        if (sysmsg && sysmsg.startsWith('Resetting Server')) this._roundReset();
        break;
      }
      default: this.dlog(`RX ${P.opName(op)}`); break;
    }
  }

  // ---------------------------------------------------------------- challenge
  // ---- donor library (v3.3.6, tightened in v3.4.0) ----
  // --clone with ONE captured browser identity = that donor backs exactly
  // ONE bot (botsPerDonor default 1 — "1 identity per bot": a machine with
  // many simultaneous tabs is its own farm tell, and 18 sessions wearing
  // one machine ID is a one-line server-side dedup). With several donors
  // captured (join once per browser/profile) the bots spread across them
  // round-robin, one bot per donor; the rest keep their own synthetic
  // per-bot identity (identities.json — unique mx per bot, stable across
  // restarts).
  _donorFP() {
    if (!this.cfg.cloneFP) return null;
    const list = this.cfg._browserFPs;
    if (Array.isArray(list) && list.length) {
      const perDonor = this.cfg.botsPerDonor || 1;
      if (this.id >= list.length * perDonor) return null; // over the tab cap — synthetic identity
      return list[this.id % list.length];
    }
    return this.cfg._browserFP || null;
  }

  _onChallenge(frame) {
    // ANSWER IN ANY STATE (v3.4.4 — THE 7.5s-stall fix). The world stream can
    // start BEFORE the 7A arrives on this build (instant joins 2026-12-21:
    // world at +1287ms, 7A at +1425ms). v3.4.3's guard only answered while
    // challenge/authed/observing — a bot whose 0x02 world had already begun
    // (state 'spawned') SILENTLY IGNORED the challenge: no 7B/e2/7d/7e/68,
    // server ghosted the session ~1s later (last world frame +2286ms), and
    // the 6.5s watchdog reported it as "world stream stalled" at +7.5-8.8s.
    // The server issues the 7A exactly once per socket — whenever it lands,
    // answer it. Idempotence by flag, not by state.
    if (this._challengeAnswered) return;
    this._challengeAnswered = true;
    // keep the live-state semantics: a spawned/observing/respawning bot stays
    // in its state (mouse loop + watchdog key off it); only a pre-world
    // 'challenge' bot becomes 'authed' as before.
    if (this.state === 'challenge') this.state = 'authed';
    const f = parse7A(frame);
    const sol = solve7B(frame);
    this.log(`◀7A ver=${f.ver} room=${f.room} nonce=${hex32(f.nonce)} table=[${f.table}]`);
    this.dlog(`  7A raw: ${frame.toString('hex')}`);

    // live client: 7B and e2 go out on the SAME tick, 7d ~10ms later
    this.log(`▶7B answer=${sol.answer} + ▶e2 (same tick, live-client timing)`);
    this.send(build7BFrame(frame));
    try {
      const digest = e2Digest(frame, this.profile, this.stdKeys);
      this.send(buildE2Frame(digest, (this.cfg.handshake || {}).e2FrameStyle || 'capture'));
      this.dlog(`▶e2 ${digest} (${this.profile})`);
    } catch (e) {
      this.log(`e2 FAILED: ${e.message}`);
    }

    const hs = this.cfg.handshake || {};
    const d7 = randInt(hs.d7DelayMs || [5, 15]);
    this.timers.push(setTimeout(() => {
      if (!this.ws) return;
      // the fingerprint is built HERE: its salt binds it to this challenge.
      // --clone: the hub decoded the browser's OWN 7d → this bot resends the
      // browser's ENTIRE blob (salt re-bound to OUR challenge) + the browser's
      // 7e verbatim. --replay7e: the browser's real h/p/q/r replace ours (s
      // stays derived from OUR mx). Before a capture arrives the bot falls
      // back to its own identity values — the log line says which mode each
      // attempt used.
      const clone = this._donorFP();
      this.clonedIdentity = !!clone; // v4.0.1: manager logs which identity class a 1008 swept
      const ov = (!clone && this.cfg.replay7e && this.cfg._browser7eFields) || null;
      const fp = buildSessionFingerprint(this.identity, frame, {
        profile: this.profile,
        seveneOverride: ov,
        browserFP: clone,
      });
      this._sessionFP = fp;
      if (this.cfg.saveCaps) {
        try { fs.appendFileSync(this.cfg.saveCaps, `${JSON.stringify({ t: 'bot7d', id: this.id, mx: fp.mx, sevenE: fp.sevenE, replay: !!ov, clone: !!clone, mode: clone ? 'donor' : (ov ? 'replay7e' : 'fresh'), diceT: fp.diceT, json: fp.json })}\n`); } catch { /* ignore */ }
      }
      this.send(build7DFrame(Buffer.from(fp.json, 'utf8'), frame));
      this._7dSent = true;
      this.log(`▶7d ${fp.json.length}B (salt=t3 ✓, ${clone ? 'BROWSER IDENTITY DONOR — their mx/cv/au/ft/ti/dq verbatim + CHALLENGE DICE derived from our own 7A (server-issued: t=answerInt, B=t4, cr=b36(t4&0xff))' : `mx=${fp.mx}`}${ov ? ', 7e=REPLAY(browser h/p/q/r + own s)' : ''})`);
      // v3.4.1: the real client sends its 7e ~150ms after the 7d, UNCONDITIONALLY
      // — both live captures: spectate join 06:38: 7d→7e +153ms; Firefox 06:41:
      // +151ms — before ANY world/spectate frame (the 7c arrives only AFTER the
      // server registers the 7e's dice). The old hold-mode gate (wait for the
      // 0xF0 spectate stream) dead-locks on sessions the server never starts
      // the stream for → registration timeout → 1002 "Invalid session" ~300ms
      // after the 7d (live-observed 2026-12-21 through 9 proxies). Fire the
      // 7e on the captured timing instead; _afterWorld's guard prevents doubles.
      // v3.4.4: the gate is GONE for instant mode too — a world stream that
      // starts BEFORE the 7A (state already 'spawned') never re-runs _onAlive,
      // so the hold/auth-only scheduling below left the 7e unsent forever.
      // Every mode now schedules _afterWorld here; the _7eSent flag keeps the
      // normal ordering (7d → world → _onAlive) single-shot.
      // v3.4.5: ONE delay, not two. v3.4.4 wrapped _afterWorld in an outer
      // 80-150ms timeout AND _afterWorld adds its own 80-150ms → 160-300ms
      // total. The 2026-12-21 19:21 WS-logger capture: 7d at 08.493 → 7e at
      // 08.647 = +154ms (earlier captures: +151/+153). Call _afterWorld
      // directly; its single [140,165] delay lands the 7e at capture timing.
      // The _7eSent flag keeps the normal ordering (7d → world → _onAlive)
      // single-shot.
      this._afterWorld();
      if (this._e5Pending) this._sendE5();
      // late spawn requested while we were still handshaking (hold/auth modes)
      if (this._spawnWanted && this.joinMode !== 'instant') {
        this._spawnWanted = false;
        this._doSpawn();
      } else if (this.autoSpawn && this.joinMode !== 'instant') {
        // respawned while under the live-slider limit — spawn right after auth
        this.autoSpawn = false;
        this._spawnRequested = true;
        this._doSpawn();
      }
    }, d7));
  }

  _sendE5() {
    if (this._e5Sent) return;
    const hs = this.cfg.handshake || {};
    if (hs.e5Style === 'off') { this._e5Sent = true; return; }
    this._e5Sent = true;
    // default 'rtt' (2026-12-24): byte 3 = the honest first-ping RTT — proven
    // to be exactly what the real client sends (packets.js header). 'fps' is
    // kept only as an A/B knob; its theory is retired.
    const style = hs.e5Style || 'rtt';
    const rtt = this._pingRttMs || this._connectRttMs;
    const pkt = P.e5Packet(style, rtt);
    if (pkt) {
      this.send(pkt);
      this.log(`▶e5 ${style}${style === 'rtt' ? ` (first-ping rtt=${rtt}ms${this._pingRttMs ? '' : ' (fallback: connect-time estimate)'})` : style === 'fps' ? ` (fps=${pkt[3]})` : ''}`);
    }
  }

  // a plausible anchor when the master hasn't given us a position yet:
  // NOT (0,0) — a cursor pinned to the exact world center is a bot tell
  _defaultAnchor() {
    const half = this.worldHalf || 4500;
    const rad = half * 0.3;
    return {
      x: Math.round((Math.random() * 2 - 1) * rad),
      y: Math.round((Math.random() * 2 - 1) * rad),
    };
  }

  // first 0x02 while live = we exist in the world
  _onAlive() {
    if (this.state === 'spawned') return;
    this.state = 'spawned';
    this.spawnedAt = Date.now();
    this.log('alive — 0x02 world stream started');
    this._afterWorld();
    // d9 is NOT a rename frame — the 2026-12-21 Firefox multibox captures show
    // it is the MULTIBOX TAG claim (Play4 sent d9 "ba" and the server answered
    // 46 "Sign in with your account before using multibox"). A plain client
    // NEVER sends d9 (Play1/Play3/Spec* have none). Default OFF since v3.4.2 —
    // sending a multibox claim without an account is a red flag we don't need.
    const hs = this.cfg.handshake || {};
    if (hs.sendD9 === true) {
      const dD9 = randInt(hs.d9DelayMs || [8, 20]);
      this.timers.push(setTimeout(() => {
        if (this.ws && this.state === 'spawned') {
          this.send(P.renamePacket(this.name));
          this.log(`▶d9 "${this.name}" (+${dD9}ms, multibox-tag frame — enable only if the account really multiboxes)`);
        }
      }, dD9));
    }
    // first input goes out immediately — the real client transmits its cursor
    // position the moment it spawns; a session that never sends input reads
    // as a bot ("Invalid session" kick).
    const first = this.mouse || this.anchor || this._defaultAnchor();
    this.anchor = { x: first.x, y: first.y };
    this.lastSentTarget = { x: first.x, y: first.y };
    this.lastMouseSendAt = Date.now();
    this.send(P.mousePacket(first.x, first.y));
    if (this.feedHeld) {
      this.send(P.ejectStartPacket());
      this.dlog('re-applied held feed after respawn');
    }
    this._startLoops();
    // safety: authed but never became alive (a respawning cell has its own
    // 5s rejoin guard in _cellDied — this one must not fire while dead)
    this.timers.push(setTimeout(() => {
      if (this.state === 'authed' && this.ws) {
        this.log('no world stream after auth — treating as dead');
        this._teardown('no-world');
        this.state = 'dead';
        this.emit('dead', this, 'no-world');
      }
    }, 8000));
  }

  // first 0x02 while holding = spectate world view (not spawned)
  _onObserving() {
    if (this.state === 'observing') return;
    this.state = 'observing';
    const first = this.mouse || this._defaultAnchor();
    this.anchor = { x: first.x, y: first.y }; // camera drifts around here
    this.log('observing (spectate session, holding — not spawned)');
    this._afterWorld();
    this._startLoops(); // gentle camera drift keeps the session warm
  }

  // 7e goes out ~150ms after the 7d, whatever the mode (single delay since
  // v3.4.5 — see _onChallenge).
  // NOTE: not before the 7d exists — a world stream that starts pre-challenge
  // (observing before auth) must not consume the 7e: the flag is only set when
  // the send is actually schedulable.
  // v3.4.8 (2026-12-25 browser WS logs, current camlan build): the REAL client
  // now fires the 68 at ~+50ms after the 7d — BEFORE the 7e at ~+150ms — and
  // the 68 payload byte is 0x64 (pre-roll captures: 0x96, after the 7e).
  // Default order/stat now match the current build; handshake.stat68Order
  // 'legacy' keeps the v3.4.5 timing (7e → 68 +50-100ms) for A/B.
  _afterWorld() {
    if (this._7eSent || !this._sessionFP) return;
    this._7eSent = true;
    const hs = this.cfg.handshake || {};
    if (hs.send7e === false) return;
    const order = hs.stat68Order || 'browser';
    const send68 = () => {
      if (!this.ws || this._68Sent || hs.send68 === false) return;
      this._68Sent = true;
      this.send(P.stat68Packet(hs.stat68Byte));
      this.log(`▶68 client-stat (order=${order}, byte=0x${(hs.stat68Byte != null ? hs.stat68Byte : 0x64).toString(16)} — current-build timing)`);
    };
    if (order === 'browser' && hs.send68 !== false) {
      const d68 = randInt(hs.stat68DelayMs || [40, 60]); // log: 7d +50ms → 68
      this.timers.push(setTimeout(send68, d68));
    }
    const d = randInt(hs.sevenEDelayMs || [140, 165]); // capture: 7d→7e +151/+153/+154ms
    this.timers.push(setTimeout(() => {
      if (!this.ws || !this._sessionFP) return;
      this.send(P.fingerprint7EPacket(this._sessionFP.sevenE));
      const note = this._sessionFP.cloned
        ? ' (browser machine identity + CHALLENGE DICE from our own 7A — h/p/q/r/b2/checksumRef all server-verifiable)'
        : this.cfg.cloneFP && !this._donorFP()
          ? ' (⚠ identity donor armed but no browser fingerprint captured yet — this attempt used our own identity values; join the game once in your browser, wait for "clone armed", let it respawn)'
          : this.cfg.cloneFP && this.id >= ((this.cfg._browserFPs || []).length || 1) * (this.cfg.botsPerDonor || 2)
            ? ' (⚠ over the botsPerDonor tab cap — synthetic identity this attempt)'
            : this.cfg.replay7e && !this.cfg._browser7eFields
            ? ' (⚠ replay7e armed but no browser 7e captured yet — this attempt used our own identity values; wait for "replay armed" and let it respawn)'
            : '';
      this.log(`▶7e ${this._sessionFP.sevenE}${note}`);
      // v3.4.5 — the 68 is NOT gated on 7c: the client fires it on a timer
      // before any 7c (2026-12-21 capture: 7e → 68 +50ms → 7c +169ms). In the
      // current build (2026-12-25 logs) the 68 goes out even EARLIER — before
      // the 7e — scheduled above. The 7c handler stays as the BACKSTOP for
      // the rare case the 7c beats every timer. 'legacy' order keeps the old
      // 7e → 68(+50-100ms) chain.
      if (order !== 'browser' && hs.send68 !== false && !this._68Sent) {
        const d68 = randInt(hs.stat68DelayMs || [50, 100]);
        this.timers.push(setTimeout(send68, d68));
      }
    }, d));
  }

  // ---------------------------------------------------------------- pre-auth mouse
  // The 2026-12-21 Firefox no-mouse captures (Play1/Play3): the real client
  // sends exactly ONE 0x10 at join — the cursor's resting spot near map
  // center ((-353,-1229), (-1045,707) in the two captures) — then goes
  // TX-silent until the world spawns it. A resting hand does not jitter, and
  // on RECONNECT the old code reused a drifted anchor (logs showed pre-auth
  // cameras at 7131,11198 — impossible resting positions). One frame, fresh
  // anchor each dial, silence — like the capture.
  _preSpawnAnchor() {
    return {
      x: Math.round((Math.random() * 2 - 1) * 1200),
      y: Math.round((Math.random() * 2 - 1) * 1200),
    };
  }

  _startPreAuthMouse() {
    this.anchor = this._preSpawnAnchor(); // fresh every dial — never the drifted one
    this.lastSentTarget = { x: this.anchor.x, y: this.anchor.y };
    this.lastMouseSendAt = Date.now();
    this.send(P.mousePacket(this.anchor.x, this.anchor.y));
    this.dlog(`TX 10 pre-auth camera ${this.anchor.x},${this.anchor.y} (single frame at join, like the Firefox captures)`);
  }

  _stopPreAuthMouse() {
    if (this.preMouseLoop) { clearInterval(this.preMouseLoop); this.preMouseLoop = null; }
  }

  _startLoops() {
    this._stopPreAuthMouse(); // spawn/observing: the main mouse loop owns 0x10 now
    if (this.mouseLoop || this.watchdog) return; // same-socket respawn: loops already running
    const hz = this.cfg.mouseHz || 25;
    const freshMs = this.cfg.inputFreshMs != null ? this.cfg.inputFreshMs : 900;
    this.mouseLoop = setInterval(() => {
      // 'respawning' = cell dead, socket alive — the real client keeps
      // moving its camera cursor on the death screen, so relaying still applies
      if (this.state !== 'spawned' && this.state !== 'observing' && this.state !== 'respawning') return;
      // 2026-12-21 Firefox captures: the client sends 0x10 ONLY on actual
      // mouse movement. Idle spectators send NOTHING for minutes (SpecMouse1:
      // 0x10-silent 11:11:51→11:12:38, only 47 pings), a spawned "NoMouse"
      // player sends nothing either (Play1/3/4), and your own Esc observation:
      // menu open → the 0x10 stream stops dead, no kick. v3.4.1's synthetic
      // wander + keepalive invented input a human never produces. Relay the
      // master's cursor only — silence is the honest idle state.
      // DIAGNOSTIC (2026-12-23, test builds only): every proxy and DIRECT run
      // "stalled" at lastWorld+~3s with an empty leaderboard. Question: is the
      // world silence a server-side kill or just an empty room + zero input?
      // A moving bot answers it — if world frames flow while moving, the
      // "stall" was an idle-empty-room false positive, NOT detection.
      // Scoped to cfg.testMode so normal operation stays relay-only.
      if (!this.mouse || Date.now() - this.lastUserMouseAt >= freshMs) {
        if (this.cfg.testMode && this.cfg.syntheticInput) {
          const t = Date.now() / 1000;
          const cx = (this.anchor && this.anchor.x) || 0, cy = (this.anchor && this.anchor.y) || 0;
          const r = 300;
          this.lastSentTarget = { x: Math.round(cx + Math.cos(t) * r), y: Math.round(cy + Math.sin(t) * r) };
          this.lastMouseSendAt = Date.now();
          this.send(P.mousePacket(this.lastSentTarget.x, this.lastSentTarget.y));
          if (!this._synthLogged) { this._synthLogged = true; this.log('▶10 synthetic wander (test-mode diagnostic)'); }
        }
        return;
      }
      const target = this.mouse;
      const moved = !this.lastSentTarget
        || Math.abs(target.x - this.lastSentTarget.x) >= 2
        || Math.abs(target.y - this.lastSentTarget.y) >= 2;
      if (moved) {
        this.lastSentTarget = { x: target.x, y: target.y };
        this.lastMouseSendAt = Date.now();
        this.send(P.mousePacket(target.x, target.y));
      }
    }, Math.round(1000 / hz));
    this.watchdog = setInterval(() => {
      // v4.0.0: ONLY a spawned (live) session can "stall". A spectator in a
      // quiet/empty room legitimately receives no world frames for minutes —
      // the 2026-12-25 live runs killed two healthy hold-mode bots at +33s
      // and +45s in room 1503 (empty room: initial burst, then silence),
      // which made the SPAWN button look dead (every spectator had torn
      // itself down by the time you clicked). Spectators now live until the
      // SERVER closes the socket (the 25s ping loop keeps ours honest).
      if (this.state !== 'spawned') return; // observing/respawning: silence is legal
      if (Date.now() - this.lastWorld > 6500) {
        // v4.3.2: half the round resets arrive WITHOUT the 0xF0 marker —
        // live 2026-12-27 (Bolt :1503, ~108-115s rounds): the same reset hit
        // some bots as 0xF0 (→ 600ms same-socket rejoin, $0) and others as
        // this silent stall (→ old code paid a FULL REDIAL through the exit
        // 50s later ≈ 32 extra dials/hour per bot — pure exit traffic, the
        // one budget that is scarce). Route the stall through the same
        // _cellDied() reset path: it rejoins with 00+name on THIS socket
        // and its built-in 5s guard falls back to the normal full respawn
        // when the socket is really gone.
        this.log('world stream stalled >6.5s — trying the same-socket rejoin (round-reset path) before a full redial');
        this.stats.deaths++;
        this._cellDied();
      }
    }, 1500);
  }

  // ---------------------------------------------------------------- same-socket cell respawn
  // The server keeps the session valid across cell deaths (live-observed:
  // the browser rejoined on the same WS with just 00+name, then d9 on the
  // first 0x02 — no new challenge/fingerprint). Reconnecting after every
  // death instead burns the per-IP connect budget AND presents a fresh
  // session each time for no reason.
  _cellDied() {
    const maxDeaths = this.cfg.maxDeathsPerSocket || 12;
    this._deathsThisSocket++;
    const livedMs = this.spawnedAt ? Date.now() - this.spawnedAt : 0;
    // a life that lasted a while resets the backoff; a death 0-2.5s after
    // spawn doubles it (cap 10s) — looks like a human mashing respawn
    this._cellBackoffMs = livedMs > 2500 ? 0 : Math.min(10000, (this._cellBackoffMs || 0) * 2 || 500);
    if (this._deathsThisSocket > maxDeaths) {
      // too many deaths on one session — fall back to a full reconnect
      // (fresh handshake, fresh dice). A real player reloads eventually too.
      this.log(`cell died (0xF0) — ${this._deathsThisSocket} deaths this socket > ${maxDeaths}, full reconnect`);
      this._teardown('death-loop');
      this.state = 'dead';
      this.emit('dead', this, 'died-f0-reconnect');
      return;
    }
    const [lo, hi] = this.cfg.cellRespawnDelayMs || [400, 1200];
    const delay = randInt([lo, hi]) + this._cellBackoffMs;
    this.state = 'respawning';
    if (this.spawnedAt) this.lastLifeMs = Date.now() - this.spawnedAt; // v4.3.3: the registry judges THIS life, not the rejoin that follows
    this.spawnedAt = 0;
    this._worldSeen = false;
    this._spawnRequested = false; // blocks the generic 0x02->alive path
    this._rejoining = true;       // alive only via the rejoin route below
    this._rejoinSent = false;
    this.log(`cell died (0xF0 spectate stream) — respawn in ${delay}ms (death ${this._deathsThisSocket} this socket${this._cellBackoffMs ? `, backoff ${this._cellBackoffMs}ms` : ''})`);
    this._cellRespawnTimer = setTimeout(() => { this._cellRespawnTimer = null; this._cellRejoin(); }, delay);
    this.timers.push(this._cellRespawnTimer);
    // if the rejoin never gets a play stream, fall back to a full reconnect
    const guard = setTimeout(() => {
      if (this.state === 'respawning' && this.ws) {
        this.log('rejoin not acknowledged within 5s (no play world stream) — full reconnect');
        this._teardown('respawn-timeout');
        this.state = 'dead';
        this.emit('dead', this, 'respawn-timeout');
      }
    }, delay + 5000);
    this.timers.push(guard);
  }

  // SPAWN button while a rejoin is pending: go NOW (drops the human delay)
  _cellRespawnNow() {
    if (this.state !== 'respawning') return;
    if (this._cellRespawnTimer) {
      clearTimeout(this._cellRespawnTimer);
      this._cellRespawnTimer = null;
    }
    this.log('respawn requested — rejoining now (SPAWN button)');
    this._cellRejoin();
  }

  // the captured rejoin: TX 00 + name. _onAlive sends the d9 + first mouse
  // when the play 0x02 stream returns (the _spawnRequested flag routes it).
  _cellRejoin() {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || this.state !== 'respawning') return;
    this.send(P.namePacket(this.name));
    this.lastSentTarget = null;
    this._worldSeen = false;
    this._rejoinSent = true; // the NEXT 0x02 is our play stream
    this.log(`rejoin — TX 00 name "${this.name}" (same socket, no new handshake)`);
  }

  // ---------------------------------------------------------------- round reset
  // 2026-12-26 live capture (reset-cross-e0.log): the game server runs ~5-minute
  // rounds. It broadcasts "Server resetting in N minutes/seconds" (0x46) and
  // at T-0 sends "Resetting Server..." + a FRESH 0x44 pid + an empty 0x31.
  // The socket is NOT closed and no 0xF0 spectate stream ever follows: the
  // server simply waits for the client to re-send 00+name and drops it into
  // the new round. That is how the real browser "plays forever" — silent
  // auto-respawn each round. v3.4.x missed this: after the reset the world
  // went quiet, the 6.5s watchdog tore the HEALTHY socket down as 'stalled',
  // and the manager waited out the 50s anti-ghost floor — producing the
  // mysterious "~90-180s deaths" on every exit. NOT a kick, NOT the IP, NOT
  // the account: the round clock.
  _roundReset() {
    if (this.state === 'spawned') {
      this.log('ROUND RESET — rejoining same socket (00+name, like the live client)');
      this.state = 'respawning';
      if (this.spawnedAt) this.lastLifeMs = Date.now() - this.spawnedAt; // v4.3.3: see constructor
      this.spawnedAt = 0;
      this._worldSeen = false;
      this._spawnRequested = false;
      this._rejoining = true;      // alive only via the rejoin route
      this._rejoinSent = false;
      // fresh pid ⇒ fresh session semantics: clear the per-dial flags so a
      // post-reset 7A (if the server re-challenges on this socket) gets
      // answered instead of ignored (re-arms the v3.4.4 any-state answer).
      this._challengeAnswered = false;
      this._7cSeen = false;
      const [lo, hi] = this.cfg.cellRespawnDelayMs || [400, 1200];
      const delay = randInt([lo, hi]);
      this._cellRespawnTimer = setTimeout(() => { this._cellRespawnTimer = null; this._cellRejoin(); }, delay);
      this.timers.push(this._cellRespawnTimer);
      const guard = setTimeout(() => {
        if (this.state === 'respawning' && this.ws) {
          this.log('rejoin not acknowledged within 5s after round reset — full reconnect');
          this._teardown('reset-rejoin-timeout');
          this.state = 'dead';
          this.emit('dead', this, 'respawn-timeout'); // fast respawn path — NOT the 50s ghost floor
        }
      }, delay + 5000);
      this.timers.push(guard);
    } else if (this.state === 'observing' || this.state === 'respawning' || this.state === 'authed' || this.state === 'challenge') {
      this.dlog('round reset — not spawned, no rejoin needed');
    }
  }

  // ---------------------------------------------------------------- spawn control (hold/auth modes)
  spawn() {
    if (this.state === 'respawning') { this._cellRespawnNow(); return; }
    if (this.state === 'spawned' || this._spawnRequested) return;
    if (this.joinMode === 'instant' && this.state !== 'observing' && this.state !== 'authed') {
      // instant bots already sent 00 at connect — spawn() only means
      // something for them AFTER a despawn (late rejoin from spectate)
      return;
    }
    this._spawnRequested = true;
    if (this._7dSent) this._doSpawn();
    else this._spawnWanted = true; // still handshaking — sent right after the 7d
  }

  _doSpawn() {
    if (!this.ws) return;
    this.send(P.namePacket(this.name));
    this.log(`spawn requested — TX 00 join name "${this.name}" (late join, ${this.joinMode} mode)`);
    this.anchor = this.anchor || (this.mouse ? { ...this.mouse } : this._defaultAnchor());
    this.lastSentTarget = null;
    this._worldSeen = false; // the next 0x02 marks us ALIVE (see _onFrame)
    // if the server refuses the late join, we keep observing — say so. BUT
    // if the world has ALSO gone quiet the socket is a zombie (server killed
    // the session silently): reconnect instead of keeping a dead spectator
    this.timers.push(setTimeout(() => {
      if (this.state === 'observing' && this._spawnRequested) {
        this._spawnRequested = false;
        if (Date.now() - this.lastWorld > 6500) {
          this.log('spawn not acknowledged AND world silent >6.5s — zombie spectator, full reconnect');
          this.stats.deaths++;
          this._teardown('spawn-zombie');
          this.state = 'dead';
          this.emit('dead', this, 'stalled');
        } else {
          this.log('spawn not acknowledged within 5s (no play world stream) — still spectating');
        }
      }
    }, 5000));
  }

  despawn() {
    if (this.state === 'respawning') {
      // dead + a rejoin pending: just cancel it and stay a spectator
      if (this._cellRespawnTimer) { clearTimeout(this._cellRespawnTimer); this._cellRespawnTimer = null; }
      this._spawnRequested = false;
      this._rejoining = false;
      this._rejoinSent = false;
      this.state = 'observing';
      this.spawnedAt = 0;
      this.log('despawn requested — pending respawn cancelled, staying spectator');
      return;
    }
    if (this.state !== 'spawned') return;
    this._spawnRequested = false;
    this._worldSeen = true;
    this.state = this.joinMode === 'auth' ? 'authed' : 'observing';
    if (this.joinMode !== 'auth') {
      this.send(P.spectatePacket()); // 01 — best guess for "back to spectate"
      this.log('despawn requested — TX 01 (back to spectate; experimental)');
    } else {
      this.log('despawn requested — back to auth-only (no join packet)');
    }
    this.spawnedAt = 0;
  }

  // ---------------------------------------------------------------- control
  setMouse(x, y) {
    this.mouse = { x, y };
    this.lastUserMouseAt = Date.now();
    this.anchor = { x, y }; // when the master goes idle, bots loiter where they were told
  }

  aliveMs() { return this.spawnedAt ? Date.now() - this.spawnedAt : 0; }

  split() {
    if (this.state !== 'spawned') return;
    const target = this.mouse || { x: 0, y: 0 };
    this.stats.splits++;
    this.send(P.splitPacket(target.x, target.y, 1));
    this.dlog(`split → 0xCB toward ${Math.round(target.x)},${Math.round(target.y)}`);
  }

  feedDown() {
    if (this.state !== 'spawned') { this.feedHeld = true; return; }
    this.feedHeld = true;
    this.send(P.ejectStartPacket());
    this.dlog('feed start (0xD7)');
  }

  feedUp() {
    this.feedHeld = false;
    if (this.state !== 'spawned') return;
    this.send(P.ejectStopPacket());
    this.dlog('feed stop (0xD8)');
  }

  send(buf) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try { this.ws.send(buf); } catch (e) { this.dlog(`send failed: ${e.message}`); }
    }
  }

  get stateLabel() {
    return `${this.state}${this.feedHeld ? ' (feeding)' : ''}`;
  }
}

module.exports = { Bot, randInt };
