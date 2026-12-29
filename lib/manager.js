'use strict';
/*
 * lib/manager.js — bot pool: spawn/respawn, proxy rotation, command fanout.
 *
 * v3.4.0 — connect-only flow + IP pacing:
 *   · joinMode "hold" is now the DEFAULT: bots connect, pass the full crypto
 *     handshake (7A→7B/e2/7d/e5/7e/7c→68) and sit as SPECTATORS. The SPAWN
 *     button / slider joins them — gradually (spawnStaggerMs), never a burst.
 *   · proxies.txt: drop proxies of ANY kind next to config.json (socks5://,
 *     socks4://, http://, https://, bare host:port, host:port:user:pass …).
 *     The 9 in config.json stay "ours" — bots fill them first (botsPerProxy
 *     each); txt proxies are the overflow + rotation pool, never the default
 *     bot count.
 *   · per-IP join pacing (perIpJoinGapMs): the 2026-12-17 09:53 run showed the
 *     1013 "Connection temporarily unavailable" refusals are a per-IP RATE
 *     limit — every proxy whose 2nd bot dialed <~300ms after the 1st was
 *     refused, every pair ≥1.1s apart got in. Dials on the same exit IP are
 *     now spaced by a configurable minimum (default 3s), scheduled ahead of
 *     time so 18 bots can never collide on one IP.
 *   · refusal-wave pause: ≥3 pre-auth refusals within 10s = the edge is hot —
 *     all new dials hold for refusalWavePauseMs (default 30s). Hammering a
 *     hot edge only deepens the flag (the 09:53 rotation retries ate instant
 *     refusals on FRESH IPs for exactly this reason).
 *   · escalating proxy cooldown: each consecutive pre-auth refusal on one
 *     proxy doubles its cooldown (60s/120s → … capped 15min); a proxy whose
 *     bot stayed alive >10s is forgiven.
 */

const { EventEmitter } = require('events');
const fs = require('fs');
const path = require('path');
const { Bot, randInt } = require('./bot');
const { ExitRegistry, keyOf } = require('./exits');
const { botUserAgent } = require('./fp');

// cosmetic URL forms of the SAME server must not restart the farm:
// the ctor observer reports the raw ctor arg ("wss://h:1504"), the send sniffer
// sees the browser-normalized ws.url ("wss://h:1504/") — one server, two strings.
const normUrl = (u) => String(u || '').trim().replace(/\/+$/, '');

// Accepts proxy entries as objects {host, port, username, password, protocol}
// or strings: "host:port", "user:pass@host:port", "host:port:user:pass",
// "socks5://user:pass@host:port", "http://host:port".
function parseProxy(entry) {
  if (typeof entry === 'object' && entry !== null) {
    return {
      host: String(entry.host || entry.hostname || ''),
      port: parseInt(entry.port, 10) || 0,
      username: entry.username || entry.user || null,
      password: entry.password || entry.pass || null,
      protocol: (entry.protocol || 'auto').toLowerCase(),
    };
  }
  const raw = String(entry || '').trim();
  if (!raw) return null;
  let protocol = 'auto';
  let rest = raw;
  const m = /^([a-z0-9]+):\/\/(.*)$/i.exec(raw);
  if (m) { protocol = m[1].toLowerCase(); rest = m[2]; }
  let auth = null;
  const at = rest.lastIndexOf('@');
  if (at >= 0) { auth = rest.slice(0, at); rest = rest.slice(at + 1); }
  let host, port, username, password;
  if (auth) {
    const c = auth.indexOf(':');
    username = c >= 0 ? auth.slice(0, c) : auth;
    password = c >= 0 ? auth.slice(c + 1) : null;
  }
  const parts = rest.split(':');
  if (parts.length === 4) { // host:port:user:pass
    host = parts[0]; port = parts[1]; username = username || parts[2]; password = password ?? parts[3];
  } else {
    host = parts[0]; port = parts[1];
  }
  if (!host || !port) return null;
  return { host, port: parseInt(port, 10), username: username || null, password: password || null, protocol };
}

function parseProxies(list) {
  return (Array.isArray(list) ? list : []).map(parseProxy).filter(Boolean);
}

/*
 * proxies.txt — one proxy per line, ANY of the formats parseProxy knows:
 *   socks5://user:pass@host:port     socks4://host:port
 *   http://host:port                https://user:pass@host:port
 *   host:port                       host:port:user:pass
 *   user:pass@host:port
 * `#` and `//` lines are comments. Unknown lines are counted and skipped.
 * Returns null when the file does not exist (perfectly fine).
 */
function loadProxyFile(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return null; }
  const proxies = [];
  let bad = 0;
  for (let raw of text.split(/\r?\n/)) {
    raw = raw.trim();
    if (!raw || raw.startsWith('#') || raw.startsWith('//')) continue;
    const p = parseProxy(raw);
    if (p && p.host && p.port) proxies.push(p); else bad++;
  }
  return { proxies, bad };
}

class BotManager extends EventEmitter {
  constructor(cfg, log = (() => {})) {
    super();
    this.cfg = cfg;
    this.log = log;
    // ---- proxy pool: config.json first ("ours"), proxies.txt as overflow ----
    // proxiesFile === '' means EXPLICITLY NO FILE (test --direct): v3.4.1's
    // --direct cleared cfg.proxies but the txt loader refilled the pool anyway
    // — the "connecting directly (your real IP!)" run actually dialed through
    // proxy [0] (2026-12-21 22:12 logs). '' is the only way to say "none".
    this.mainProxies = parseProxies(cfg.proxies);
    for (const p of this.mainProxies) p.origin = 'main';
    this.fileProxies = [];
    const file = cfg.proxiesFile === '' ? '' : (cfg.proxiesFile != null ? String(cfg.proxiesFile) : 'proxies.txt');
    if (file) {
      const abs = path.isAbsolute(file) ? file : path.join(process.cwd(), file);
      const loaded = loadProxyFile(abs);
      if (loaded) {
        // v4.0.0 SESSION-aware dedupe: gateway providers (geekproxy shape)
        // multiplex MANY sticky sessions on ONE host:port — the USERNAME is
        // the session, and each session is its own exit IP. Deduping by
        // host:port silently dropped all but the first session per gateway
        // port (9 pool lines parsed → "2 usable" in the 2026-12-25 sandbox
        // pool). keyOf (host:port@user) is the unit the exit registry uses
        // too, so pool ⇄ registry agree on what an "exit" is.
        const seen = new Set(this.mainProxies.map((p) => keyOf(p)));
        for (const p of loaded.proxies) {
          const k = keyOf(p);
          if (seen.has(k)) continue; // config.json wins over a txt duplicate
          seen.add(k);
          p.origin = 'file';
          this.fileProxies.push(p);
        }
        this.log(`[pool] proxies.txt: ${this.fileProxies.length} usable (${loaded.bad} skipped) — ${this.mainProxies.length} main + ${this.fileProxies.length} extra = ${this.mainProxies.length + this.fileProxies.length} IPs`);
      }
    }
    this.proxies = [...this.mainProxies, ...this.fileProxies];
    // ---- v4.0.0 exit health registry (the "burned IP" system) ----
    // persistent per-exit state machine: cold → warm (a bot lived >10s) /
    // degraded (took a strike) → burned (3 strikes, quarantined, never
    // auto-retried). `node server.js exits` reports, `--reset` revives.
    this.exits = new ExitRegistry(cfg, (m) => this.log(m));
    const freshExits = this.exits.ensure(this.proxies);
    const ec = this.exits.counts();
    if (this.proxies.length) {
      this.log(`[exits] ${this.proxies.length} exit(s): ${ec.warm} warm · ${ec.cold} cold · ${ec.degraded} degraded · ${ec.burned} burned${freshExits ? ` (${freshExits} new → cold)` : ''} — burned exits are never dialed`);
      if (ec.burned) this.log('[exits] ⚠ burned exits present — reset with: node server.js exits --reset <key|all>');
      // resolve the REAL exit IP behind each sticky session (geekproxy shape:
      // one gateway host, one port per exit) — fire-and-forget, non-fatal
      this.exits.resolve(this.proxies).then((n) => {
        if (n) {
          const ips = new Set();
          for (const r of this.exits.exits.values()) if (r.exitIp) ips.add(r.exitIp);
          this.log(`[exits] resolved ${n} exit IP(s) — ${ips.size} distinct exit IP(s) behind ${this.proxies.length} session(s)`);
        }
      }).catch(() => {});
    }
    this.bots = [];
    this.running = false;
    this.gameUrl = null;
    this.origin = null;
    this.profile = cfg.profile && cfg.profile !== 'auto' ? cfg.profile : null;
    this.joinMode = cfg.joinMode === 'hold' ? 'hold' : (cfg.joinMode === 'auth' ? 'auth' : 'instant');
    this.transport = cfg.transport === 'tunnel' ? 'tunnel' : (cfg.transport === 'utls' ? 'utls' : 'direct');
    // v3.4.1 utls: log the per-proxy TLS identity table at boot — each proxy
    // keeps its own browser build (ClientHello + UA) on every dial/restart
    if (this.transport === 'utls' && this.proxies.length) {
      const { table } = require('./tls-profiles');
      this.log(`[pool] TLS identities (libcurl-impersonate, stable per proxy):\n${table(this.proxies).map((l) => `  ${l}`).join('\n')}`);
    }
    this.tunnelHub = null; // wired by the hub (registerTunnel/tunnelSend)
    this.clientUa = cfg.clientUa || null; // real browser UA relayed by the userscript
    this.maxLive = null; // null = all (joinMode decides); number = spawn slider
    this.proxyCursor = 0;
    this.unhealthy = new Map(); // host:port -> cooldown-until ts
    this.respawnTimers = [];
    // ---- v3.4.0 IP pacing state ----
    this._lastDialAt = new Map();     // host:port -> reserved dial ts (schedule time)
    this._refusals = [];              // ts of recent pre-auth refusals (wave detector)
    this._fleetPausedUntil = 0;        // hold all new dials until this ts
    this._proxyFails = new Map();     // host:port -> consecutive pre-auth refusals
    // ---- v4.0.1 GATEWAY (proxy port) state ----
    // One gateway host:port (e.g. rst.geekproxy.net:1080) is shared by MANY
    // sticky-session exits. The 12:56 run showed the GATEWAY itself chokes:
    // the first ~5 concurrent CONNECT tunnels through one port succeed, the
    // 6th+ stalls for 15s then fails ("connect failed via all transports") —
    // a per-account/per-port concurrent-CONNECT cap, not an exit-IP verdict.
    // So: cap concurrent tunnels per gateway, cool the GATEWAY on fail storms,
    // and exits.js never burns an exit for proxyfail.
    this._gwFails = new Map();      // gateway -> [fail ts] (storm detector)
    this._gwCoolUntil = new Map();  // gateway -> cooldown-until ts
    // ---- v4.3.2 dial-claims + warm-only dialing ----
    // The 2026-12-27 live run: the initial wave picks ALL bot slots in one
    // synchronous tick, BEFORE any bot exists — the slot-aware load map saw
    // nothing and 15/18 bots piled onto ONE warm exit; the server enforces
    // ~2 sessions/IP, so the excess got stonewalled (challenge-timeout) →
    // 15 strikes → the farm burned its own best exit. A CLAIM = "this
    // proxy's slot is promised to a scheduled dial that hasn't gone live".
    this._claims = new Map(); // keyOf(proxy) -> promised-but-not-live dials
    this.dialWarmOnly = cfg.dialWarmOnly !== false; // --dial-any / config dialWarmOnly:false probes cold exits too
  }

  perIpJoinGapMs() {
    return this.cfg.perIpJoinGapMs != null ? this.cfg.perIpJoinGapMs : 3000;
  }

  _gwOf(proxy) { return proxy ? `${proxy.host}:${proxy.port}` : null; }

  // v4.3.2: live load per exit key = bots holding a live slot + pending
  // claims. One source of truth for _pickProxy and the hold-release check.
  _liveLoad() {
    const load = new Map();
    for (const b of this.bots) {
      if (!b.proxy || b.stopping) continue;
      if (b.state === 'dead' || b.state === 'idle') continue; // its slot is free
      load.set(keyOf(b.proxy), (load.get(keyOf(b.proxy)) || 0) + 1);
    }
    for (const [k, n] of this._claims) {
      if (n > 0) load.set(k, (load.get(k) || 0) + n);
    }
    return load;
  }

  _claim(proxy) {
    if (!proxy) return;
    const k = keyOf(proxy);
    this._claims.set(k, (this._claims.get(k) || 0) + 1);
  }

  _releaseClaim(proxy) {
    if (!proxy) return;
    const k = keyOf(proxy);
    const n = (this._claims.get(k) || 0) - 1;
    if (n > 0) this._claims.set(k, n); else this._claims.delete(k);
  }

  // v4.3.2 dialWarmOnly: the candidate set the farm is willing to DIAL right
  // now. When the registry knows WARM exits, cold/bad-class ones are never
  // dialed — a cold dial through a business exit is ~100% join-dropped (live
  // A/B, session 25) and every attempt spends exit traffic + registry
  // strikes. Cold-probe discovery only when NOTHING is warm yet.
  _dialCandidates() {
    if (!this.dialWarmOnly) return this.proxies;
    const warm = this.proxies.filter((p) => {
      const r = this.exits.rec(keyOf(p));
      return r && r.state === 'warm';
    });
    return warm.length ? warm : this.proxies;
  }

  // side-effect-free "would _pickProxy return something right now?" — the
  // hold-interval release needs the same filters without consuming LRU
  // stamps (pick() calls noteDial, which must not fire from a poll).
  _dialableExists() {
    const now = Date.now();
    const cap = this.cfg.botsPerProxy || 1;
    const load = this._liveLoad();
    return this._dialCandidates().some((p) =>
      (this.unhealthy.get(keyOf(p)) || 0) <= now &&
      (load.get(keyOf(p)) || 0) < cap &&
      this.exits.usable(keyOf(p)));
  }

  /*
   * v4.3.0: the gateway cap now counts DIALS IN FLIGHT (state 'connecting'),
   * not established tunnels. The v4.0.1 evidence was a CONNECT storm — "the
   * 6th+ concurrent dial hung 15s and died" — but the old semantics also
   * counted HELD sockets, so a pool whose lines all share one proxy port
   * (every geekproxy line goes through :1080 or :8989) could never show
   * more than maxPerGateway CONNECTED bots, whatever botsPerProxy said —
   * "6 proxies × botsPerProxy 2 = 12, but the HUD said max 4". Held tunnels
   * are cheap for a gateway port; concurrent CONNECTs are what chokes it.
   */
  _gwActiveCount(gw) {
    let n = 0;
    for (const b of this.bots) {
      if (b.state !== 'connecting' || b.stopping) continue;
      if (!b.proxy) continue;
      if (`${b.proxy.host}:${b.proxy.port}` === gw) n++;
    }
    return n;
  }

  // established (held) tunnels through this gateway port right now — advisory
  // only: if the provider port dislikes holding many, connect-fails will say so
  _gwHeldCount(gw) {
    let n = 0;
    for (const b of this.bots) {
      if (!b.proxy || b.stopping) continue;
      if (b.state === 'dead' || b.state === 'idle' || b.state === 'connecting') continue;
      if (`${b.proxy.host}:${b.proxy.port}` === gw) n++;
    }
    return n;
  }

  /* v4.0.1: connect-fail storm on one GATEWAY port → cool the GATEWAY (not
   * the exits — the 12:56 run burned 8/9 healthy exit sessions in 60s for
   * what was proxy-port congestion). Logged with an explicit "this is the
   * proxy port, not your IPs" so the exits table and this line read together. */
  _noteGatewayFail(proxy) {
    const gw = this._gwOf(proxy);
    if (!gw) return;
    const now = Date.now();
    const win = this.cfg.gatewayStormWindowMs != null ? this.cfg.gatewayStormWindowMs : 20000;
    const thr = this.cfg.gatewayStormThreshold != null ? this.cfg.gatewayStormThreshold : 3;
    const cool = this.cfg.gatewayCoolMs != null ? this.cfg.gatewayCoolMs : 90000;
    const list = (this._gwFails.get(gw) || []).filter((t) => now - t <= win);
    list.push(now);
    this._gwFails.set(gw, list);
    if (list.length >= thr && (this._gwCoolUntil.get(gw) || 0) <= now) {
      this._gwCoolUntil.set(gw, now + cool);
      this.log(`[pool] GATEWAY ${gw} is refusing/stalling tunnels (${list.length} connect-fails in ${Math.round(win / 1000)}s) — cooling it ${Math.round(cool / 1000)}s. That is the PROXY PORT, not your exit IPs: exits are not penalized for gateway congestion.`);
    }
  }

  /*
   * _scheduleDial(proxy, wantedDelay, act) — every NEW socket dial goes through
   * here. Four gates stack on top of the caller's delay:
   *   1. fleet pause (refusal wave — the edge is hot)
   *   2. per-IP join gap: dials through the same exit IP are pushed apart so
   *      the server's per-IP rate limit (observed: 2nd dial <~300ms after the
   *      1st → 1013; ≥1.1s → both in) can never fire. The slot is RESERVED at
   *      schedule time, so several pending dials queue up in order.
   *   3. gateway cooldown (v4.0.1): a connect-fail storm on the shared proxy
   *      port holds every dial through that port.
   *   4. gateway concurrency cap (v4.0.1, v4.3.0 semantics): at most
   *      maxPerGateway (default 4) DIALS IN FLIGHT per proxy port — the
   *      dial re-checks every 1.5s until a CONNECT slot frees instead of
   *      piling the 6th concurrent dial onto a port that chokes at 5.
   *      Established (held) tunnels no longer count toward the cap, so
   *      botsPerProxy × pool can exceed 4 CONNECTED bots per port.
   * Returns the final delay used (callers log it).
   */
  _scheduleDial(proxy, wantedDelay, act) {
    let delay = Math.max(0, wantedDelay | 0);
    const pauseLeft = this._fleetPausedUntil - Date.now();
    if (pauseLeft > 0) delay += pauseLeft;
    const gap = this.perIpJoinGapMs();
    if (proxy && gap > 0) {
      // v4.0.0: pace by the RESOLVED EXIT IP (registry) when known — two
      // sticky sessions on one gateway port are two exit IPs and must not
      // throttle each other; an unresolved session paces by its own key
      const rec = this.exits ? this.exits.rec(keyOf(proxy)) : null;
      const key = (rec && rec.exitIp) || keyOf(proxy);
      const push = (this._lastDialAt.get(key) || 0) + gap - Date.now();
      if (push > delay) delay = push;
      this._lastDialAt.set(key, Date.now() + delay); // reserve the slot
    }
    if (proxy) {
      const gcool = (this._gwCoolUntil.get(this._gwOf(proxy)) || 0) - Date.now();
      if (gcool > delay) delay = gcool;
    }
    const t = setTimeout(() => {
      this.respawnTimers = this.respawnTimers.filter((x) => x !== t);
      const cap = this.cfg.maxPerGateway != null ? this.cfg.maxPerGateway : 4;
      let tries = 0;
      const go = () => {
        if (!this.running) return;
        const gw = this._gwOf(proxy);
        if (gw && cap > 0 && this._gwActiveCount(gw) >= cap && tries < 100) {
          tries++;
          const t2 = setTimeout(go, 1500);
          this.respawnTimers.push(t2);
          return;
        }
        if (tries >= 100) {
          this.log(`[pool] gateway ${gw} still at the ${cap} in-flight-dial cap after 150s — dialing anyway (watch for connect-fails)`);
        }
        // v4.3.0: advisory once per port when many HELD tunnels pile up — if
        // connect-fails appear around here, it is the provider port's limit,
        // not the exits (exits are never penalized for gateway congestion)
        const warnAt = this.cfg.warnHeldPerGateway != null ? this.cfg.warnHeldPerGateway : 6;
        if (gw) {
          const held = this._gwHeldCount(gw);
          this._gwHeldWarned = this._gwHeldWarned || new Set();
          if (held >= warnAt && !this._gwHeldWarned.has(gw)) {
            this._gwHeldWarned.add(gw);
            this.log(`[pool] gateway ${gw} now HOLDS ${held} established tunnels — fine unless connect-fails appear; if they do, that is the provider port, not your exit IPs (spread lines across ports, or lower maxPerGateway)`);
          }
        }
        act();
      };
      go();
    }, delay);
    this.respawnTimers.push(t);
    return delay;
  }

  /* pre-auth refusals cluster → the edge has gone hot → hold ALL dials a bit.
   * The 09:53 rotation lesson: right after the kick wave even FRESH webshare
   * IPs were refused pre-auth — retrying instantly only burns the pool. */
  _noteRefusal() {
    const now = Date.now();
    const win = this.cfg.refusalWaveWindowMs != null ? this.cfg.refusalWaveWindowMs : 10000;
    this._refusals.push(now);
    this._refusals = this._refusals.filter((t) => now - t <= win);
    const thr = this.cfg.refusalWaveThreshold != null ? this.cfg.refusalWaveThreshold : 3;
    if (this._refusals.length >= thr && this._fleetPausedUntil <= now) {
      const pause = this.cfg.refusalWavePauseMs != null ? this.cfg.refusalWavePauseMs : 30000;
      this._fleetPausedUntil = now + pause;
      this.log(`[pool] fleet pause: ${this._refusals.length} pre-auth refusals in ${Math.round(win / 1000)}s — holding all new dials ${Math.round(pause / 1000)}s (the edge is hot; hammering deepens the flag)`);
    }
  }

  detectProfile(hostOrUrl) {
    const s = String(hostOrUrl || '');
    return /play\.gota\.io|^play$|std/.test(s) ? 'std' : 'camlan';
  }

  // ---------------------------------------------------------------- lifecycle
  setServer(url, origin, host) {
    const profile = this.profile || this.detectProfile(host || url);
    const nurl = normUrl(url);
    if (!this.running) {
      this.gameUrl = nurl;
      this.origin = origin || null;
      this.profile = profile;
      this.start();
      return { url: nurl, profile };
    }
    if (normUrl(this.gameUrl) === nurl) {
      clearTimeout(this._srvTimer); // flip-flop settled back on the current server — cancel
      this._srvPending = null;
      return { url: nurl, profile };
    }
    // flip-flop guard (2026-12-21 22:12 logs): while you sit in the HUB the
    // userscript alternates between your last two game servers every 2-7s,
    // and every change destroyed + redialed the whole farm — it killed two
    // LIVE 4.5s sessions (world stream + leaderboard flowing) mid-test. A
    // REAL server switch is stable across announcements; thrash never
    // settles. So: a change applies only after it survives 8s unchanged.
    clearTimeout(this._srvTimer);
    this._srvPending = { url, origin, host };
    this._srvTimer = setTimeout(() => {
      const p = this._srvPending;
      this._srvPending = null;
      if (!p || !this.running || normUrl(this.gameUrl) === normUrl(p.url)) return;
      this.gameUrl = normUrl(p.url);
      this.origin = p.origin || null;
      const pprofile = this.profile || this.detectProfile(p.host || p.url);
      this.profile = pprofile;
      this.log(`game server change settled → ${this.gameUrl} (${pprofile}), restarting bots (was stable 8s)`);
      this.stopBots(false);
      this.start();
    }, 8000);
    this.log(`game server change → ${nurl} (${profile}) held 8s — flip-flop guard (hub pages alternate servers while you sit in the menu)`);
    return { url: nurl, profile };
  }

  start() {
    if (!this.gameUrl) { this.log('no game server yet — waiting for the userscript to report one'); return; }
    this.running = true;
    // tunnel: hold the dial until the browser finished ITS OWN login (its 7e
    // captured by the hub) — dialing while the browser is mid-handshake races
    // its connect and gets the 1013 "temporarily unavailable" refusal
    // (observed 2026-12-17 22:47:55: bot dialed 50ms after the browser's 7A,
    // instant 1013). 30s fallback so this can never hard-block.
    //
    // clone: ADDITIONALLY hold until the user LEAVES the game in the browser.
    // Both 2026-12-17 runs (23:22:12 and 23:23:55) dialed ~200ms after
    // "clone armed" while the browser was still playing — the server saw the
    // SAME fingerprint on two live sessions and 1008-kicked the duplicate
    // (the bot) ~28ms after its 7e. The hub watches the browser's 0x10
    // heartbeat (~35-40/s in game, silent at the menu) and sets
    // cfg._browserLeft once it goes quiet. No timeout here on purpose:
    // dialing into a still-live browser session is the very bug under test.
    const cloneHold = !!this.cfg.cloneFP && !this.cfg._browserLeft;
    if (cloneHold || (this.transport === 'tunnel' && !this.cfg._browserAuthed)) {
      const t0 = Date.now();
      let saidStep2 = false;
      this.log(this.cfg.cloneFP
        ? 'clone gate: 2 steps — (1) join a gota.io game in your browser once; (2) when the hub prints "clone armed", LEAVE via the MENU button (⚠ ESC only pauses — the socket stays open and the gate will not release; the hub watches your 0x10 heartbeat). KEEP THE TAB OPEN. The bot dials the moment you are actually out.'
        : 'tunnel: holding the dial until your browser finishes its own login (its 7e captured) — avoids racing its connect');
      const gate = setInterval(() => {
        if (!this.running) { clearInterval(gate); return; }
        if (this.cfg.cloneFP) {
          if (this.cfg._browserLeft) {
            clearInterval(gate);
            this._startBots();
            return;
          }
          // fingerprint armed but the browser still in game → say STEP 2 once
          if (!saidStep2 && this.cfg._browserAuthed && this.cfg._browserFP) {
            saidStep2 = true;
            this.log('clone gate: fingerprint armed ✓ — now LEAVE the game via the MENU button (ESC only pauses, the socket stays open; watch for "browser LEFT"). KEEP THE TAB OPEN, do not CTRL+F5.');
          }
          return; // hold indefinitely — leaving the game IS the procedure
        }
        if (this.cfg._browserAuthed || Date.now() - t0 > 30000) {
          clearInterval(gate);
          if (!this.cfg._browserAuthed) this.log('tunnel: no browser 7e within 30s — dialing anyway');
          this._startBots();
        }
      }, 250);
      this.respawnTimers.push(gate); // stopBots clears it (clearTimeout clears intervals too)
      return;
    }
    this._startBots();
  }

  _startBots() {
    const total = this.totalWanted();
    const tunnel = this.transport === 'tunnel';
    const utls = this.transport === 'utls';
    const nProxies = tunnel ? 0 : this.proxies.length;
    const [lo, hi] = this.cfg.connectStaggerMs || [1000, 2500];
    const gap = this.perIpJoinGapMs();
    const mode = this.joinMode === 'hold' ? 'CONNECT-ONLY (spectate — join them later with SPAWN / the slider)' : `join=${this.joinMode}`;
    const viaTxt = tunnel ? ' via BROWSER TUNNEL (all bots share your IP; proxies ignored)' : (nProxies ? ` via ${nProxies} proxy(ies)${utls ? ' · per-proxy impersonated TLS (utls)' : ''}` : ` (direct${utls ? ' · impersonated TLS (utls)' : ''})`);
    // v4.3.0: say WHERE the number came from. "I set botsPerProxy:2 and still
    // got 6 bots" was invisible before: a pinned `count` (config.json or a
    // donors.json donor-capacity default) overrides the pool math silently.
    {
      const cap = this.cfg.botsPerProxy || 1;
      const base = tunnel ? 0 : (this.mainProxies.length || this.proxies.length);
      if (this.cfg.count != null && !tunnel) {
        this.log(`farm size: ${total} — count=${this.cfg.count} is PINNED (pool math would be ${base} exit(s) × botsPerProxy ${cap} = ${base * cap}). Pin sources: an explicit "count" in config.json / --count N, or the donors.json default (donors × botsPerDonor) — to override the donor default set an EXPLICIT count; "count": null re-applies the donor pin.`);
      } else if (base) {
        this.log(`farm size: ${total} = ${base} exit(s) × botsPerProxy ${cap}`);
      }
    }
    this.log(`connecting ${total} bot(s) on ${this.gameUrl} [profile=${this.profile}, ${mode}${this.maxLive != null ? `, live<=${this.maxLive}` : ''}]${viaTxt} — staggered ${lo}-${hi}ms, min ${gap}ms per exit IP`);
    let held = 0;
    for (let i = 0; i < total; i++) {
      const proxy = nProxies ? this._pickProxy() : null;
      if (nProxies && !proxy) {
        // nothing dialable RIGHT NOW (all burned/cooling, or warm-only with
        // the warm exits at cap) — hold this bot's dial instead of hammering
        // a quarantined IP
        held++;
        this._holdUntilExitFrees((p) => {
          this.log(`connecting held bot B${i} on the freed exit`);
          this._spawnBot(i, p);
        });
        continue;
      }
      // v4.3.2: claim the slot NOW — this loop hands out every slot in one
      // synchronous tick and the load map can't see a bot that doesn't
      // exist yet. The claim is released the moment the bot dials live.
      if (proxy) this._claim(proxy);
      // first bot connects immediately, the rest trickle in one by one —
      // N logins in the same second from one farm is a server-side flag.
      // _scheduleDial additionally spaces same-IP dials (perIpJoinGapMs).
      const wanted = i === 0 ? 0 : randInt([lo, hi]);
      this._scheduleDial(proxy, wanted, () => {
        if (!this.running) { this._releaseClaim(proxy); return; }
        this._spawnBot(i, proxy);
      });
    }
    if (held) {
      this.log(`holding ${held} bot(s) for now — no dialable exit slot at boot (${this.dialWarmOnly ? 'warm-only dialing: ON' : 'all exits busy/burned'}). Held bots dial the moment a slot frees (a bot dying, an exit warming up). Probing cold exits too: --dial-any`);
    }
  }

  // default bot count = the MAIN proxies' capacity only — proxies.txt entries
  // widen the rotation pool, they never silently raise the farm size.
  totalWanted() {
    const c = this.cfg;
    if (c.count != null) return c.count;
    if (this.transport === 'tunnel') return 1;
    const base = this.mainProxies.length || this.proxies.length;
    if (base) return base * (c.botsPerProxy || 1);
    return 1;
  }

  _botJoinMode(index) {
    // maxLive slider wins over the config default: bots beyond the limit
    // stay connected as spectators until the slider moves
    if (this.maxLive != null && index >= this.maxLive) return 'hold';
    return this.joinMode;
  }

  /*
   * Slot-aware pick (v3.3.6 + v4.0.0): the server enforces ~2 sessions per IP,
   * so a proxy entry already holding botsPerProxy LIVE bots is full. Among
   * entries with free slots the EXIT REGISTRY orders the candidates:
   * warm (LRU) first, then cold (round-robin), degraded last. BURNED exits
   * are never returned — when every usable candidate is exhausted this
   * returns null and the caller must NOT dial (all-burned hold).
   */
  _pickProxy() {
    const now = Date.now();
    const cap = this.cfg.botsPerProxy || 1;
    const load = this._liveLoad(); // v4.3.2: live bots + pending claims
    const candidates = this._dialCandidates();
    const free = [];
    for (let i = 0; i < candidates.length; i++) {
      const p = candidates[i];
      if ((this.unhealthy.get(keyOf(p)) || 0) > now) continue; // session-keyed cooldown
      if ((load.get(keyOf(p)) || 0) >= cap) continue;
      free.push(p);
    }
    if (free.length) {
      // "ours" first: when config.json mains are in the free list, the
      // registry orders among THEM; txt extras only get a turn once every
      // main is at its cap (registry.pick never returns a burned exit)
      const mains = free.filter((p) => p.origin !== 'file');
      const pool = mains.length ? mains : free;
      const pick = this.exits.pick(pool) || this.exits.pick(free);
      if (pick) return pick;
      // registry returned null: every candidate is burned → fall through
    }
    // everything is cooling/at-cap/burned — last resort among healthy, but
    // still never a burned exit. v4.3.2: warm-only restricts the last resort
    // to the same candidate set AND disables the over-cap squeeze — when
    // every warm exit holds botsPerProxy LIVE bots we HOLD (the ~2
    // sessions/IP wall is exactly what squeezing caused in the 2026-12-27
    // live run: 6 bots through one exit → stonewall → 15 strikes → the farm
    // burned its own best exit). The squeeze stays available for cold
    // discovery (dial-any / nothing warm).
    const warmTierExists = this.dialWarmOnly && candidates !== this.proxies;
    if (!free.length && warmTierExists) return null; // warm exits all at cap/cooling → hold, don't squeeze
    const healthy = candidates.filter((p) =>
      (this.unhealthy.get(keyOf(p)) || 0) <= now && this.exits.usable(keyOf(p)));
    if (healthy.length) return healthy.sort((a, b) => (load.get(keyOf(a)) || 0) - (load.get(keyOf(b)) || 0))[0];
    const usable = candidates.filter((p) => this.exits.usable(keyOf(p)));
    if (candidates.length && !usable.length) return null; // ALL burned (or warm-only: nothing warm is dialable)
    return usable[this.proxyCursor++ % Math.max(1, usable.length)] || null;
  }

  // all-burned hold: no usable exit → wait in silence until a reset revives
  // one (the user runs `node server.js exits --reset …`), then run `revive()`
  _holdUntilExitFrees(revive) {
    if (!this._exitHoldLogged) {
      this._exitHoldLogged = true;
      const allBurned = !this.proxies.some((p) => this.exits.usable(keyOf(p)));
      this.log(allBurned
        ? '[exits] ✗ EVERY exit is BURNED — all dials held. Nothing will retry on its own. Fix: add proxies to proxies.txt, or reset: node server.js exits --reset all'
        : `[exits] no dialable exit slot right now (warm-only dialing ${this.dialWarmOnly ? 'ON' : 'off'}) — dial(s) held until a slot frees: a bot dying, an exit warming up, or node server.js exits --reset`);
    }
    const hold = setInterval(() => {
      if (!this.running) { clearInterval(hold); return; }
      if (this._dialableExists()) {
        clearInterval(hold);
        this.respawnTimers = this.respawnTimers.filter((x) => x !== hold);
        this._exitHoldLogged = false;
        this.log('[exits] an exit is usable again — resuming held dial(s)');
        const next = this._pickProxy();
        if (!next) { this._holdUntilExitFrees(revive); return; } // lost the race for the last slot
        // v4.3.2: keep this freed slot OURS across the dial gap — without the
        // claim, two held bots waking in the same 15s poll can both grab the
        // same freed slot (the load map only sees live bots). Released the
        // moment the revived bot goes 'connecting' (revive → start() is
        // synchronous, so no other pick can slip into the gap).
        this._claim(next);
        this._scheduleDial(next, 0, () => {
          this._releaseClaim(next);
          if (!this.running) return;
          revive(next);
        });
      }
    }, 15000);
    this.respawnTimers.push(hold);
  }

  _spawnBot(id, proxy) {
    // v3.4.1 utls: one TLS identity per proxy (or per bot id when direct) —
    // the WS header UA comes from the SAME profile that owns the ClientHello
    let tlsProfile = null;
    if (this.transport === 'utls') {
      const { profileForProxy, profileForBot, PROFILE_POOL } = require('./tls-profiles');
      tlsProfile = proxy ? profileForProxy(proxy) : profileForBot(id);
      // --target flag (server.js test): pin the ClientHello profile for one run
      if (this.cfg._tlsTargetOverride) {
        const ov = PROFILE_POOL.find((p) => p.target === this.cfg._tlsTargetOverride);
        if (ov) tlsProfile = ov;
      }
    }
    const bot = new Bot({
      id,
      gameUrl: this.gameUrl,
      origin: this.origin || this.cfg.pageOrigin || null,
      userAgent: tlsProfile ? tlsProfile.ua : botUserAgent(id, this.clientUa),
      tlsProfile,
      proxy,
      profile: this.profile || this.detectProfile(this.gameUrl),
      stdKeys: this.cfg.stdKeys || null,
      joinMode: this._botJoinMode(id),
      transport: this.transport,
      hubTransport: this.tunnelHub,
      cfg: this.cfg,
      log: (line) => { this.log(line); },
    });
    bot.on('dead', (b, reason) => this._onBotDead(b, reason));
    bot.on('log', (line) => this.emit('log', line));
    this.bots.push(bot);
    bot.start();
    // v4.3.2: the bot is live-connecting now — it counts in the load map on
    // its own, so the pre-dial claim can go (leaks would fake a full exit).
    this._releaseClaim(proxy);
    return bot;
  }

  // shared tail of every respawn path: set the current slider join mode and
  // dial (used by _onBotDead's respawn() and the all-burned hold)
  _reviveBot(bot) {
    if (!this.running) return;
    if (bot.retired) return; // v4.0.2: parked over-capacity bot
    bot.joinMode = this._botJoinMode(bot.id);
    bot.autoSpawn = bot.joinMode === 'hold' && this.maxLive != null && bot.id < this.maxLive;
    this.log(`respawning B${bot.id} (${bot.joinMode}${bot.autoSpawn ? ' +auto-spawn' : ''})`);
    bot.start();
  }

  /*
   * v4.0.2 onDonorArmed() — called by server.js the moment a donor identity
   * is captured MID-RUN (the user's 13:24 flow: server started while
   * spectating, browser joined 300ms later). v4.0.1 only armed cloneFP at
   * STARTUP from donors.json — a mid-run capture left cloneFP false, so all
   * 9 bots handshook with SYNTHETIC mx values and the two that joined got
   * swept (1008 "Invalid session") ~2s after the join packet.
   *
   * Now: arm immediately + recycle. A bot's machine identity is fixed for
   * the life of its socket (the 7d rides the challenge), so bots that already
   * handshook synthetic get a CLEAN 1000 close (destroy — no 'dead' event, no
   * exit strike) and respawn 2-5s later wearing the donor. Bots beyond donor
   * capacity are RETIRED: they would respawn synthetic forever (1008 bait).
   */
  onDonorArmed() {
    const donors = (Array.isArray(this.cfg._browserFPs) ? this.cfg._browserFPs.length : 0);
    const per = this.cfg.botsPerDonor || 1;
    const cap = donors * per;
    if (!this.bots.length) return;
    this.log(`[pool] donor capacity: ${donors} donor(s) × ${per} = ${cap} bot(s) can wear a REAL machine identity`);
    let recycled = 0;
    let retired = 0;
    let donorLive = 0;
    for (const b of this.bots) {
      if (b.stopping) continue;
      if (b.clonedIdentity && b.state !== 'dead' && b.state !== 'idle') { donorLive++; continue; } // never touch a live donor socket
      if (b.state === 'dead' || b.state === 'idle') {
        // not holding a socket — its next handshake picks the donor up on its own
        if (b.id >= cap) { if (!b.retired) { b.retired = true; retired++; } }
        continue;
      }
      if (b.id >= cap) {
        if (!b.retired) {
          b.retired = true;
          retired++;
          b.destroy(); // clean close; no respawn (retired)
        }
        continue;
      }
      if (b.clonedIdentity) { donorLive++; continue; } // already wearing a donor
      // synthetic socket under the cap → clean close + respawn with the donor
      recycled++;
      b.destroy();
      const t = setTimeout(() => {
        this.respawnTimers = this.respawnTimers.filter((x) => x !== t);
        if (!this.running || b.retired) return;
        this.log(`[pool] B${b.id} recycled — its next challenge is answered with the DONOR identity (synthetic 7d was already on the old socket)`);
        this._reviveBot(b);
      }, 2000 + Math.random() * 3000);
      this.respawnTimers.push(t);
    }
    const bits = [];
    if (recycled) bits.push(`${recycled} recycled (clean close → respawn with the donor identity)`);
    if (donorLive) bits.push(`${donorLive} already on donor identities`);
    if (retired) bits.push(`${retired} RETIRED (over capacity — they would wear synthetic and eat 1008s; grow the library: one join per browser profile, or tools/warm.js)`);
    if (bits.length) this.log(`[pool] mid-run donor arm: ${bits.join(' · ')}`);
  }

  _onBotDead(bot, reason) {
    if (!this.running) return;
    if (bot.retired) { // v4.0.2: a retired bot's death is final — no respawn loop
      const rk = bot.proxy ? keyOf(bot.proxy) : null;
      if (rk) this.exits.record(rk, ExitRegistry.classify(reason), `retired: ${reason}`);
      return;
    }
    // ---- exit-registry verdict (v4.0.0): one place, persisted ----------
    // a life >10s = PASS (clears strikes, marks the exit warm). v4.0.1 split:
    // only preauth/silent are EXIT verdicts (strike toward burn). 'identity'
    // (1008) and 'proxyfail' (connect-failed) are recorded as history only —
    // the 12:56 run burned 8/9 healthy exits for those two classes.
    const exitKey = bot.proxy ? keyOf(bot.proxy) : null;
    // v4.3.3: the rejoin paths (round reset / cell death) zero spawnedAt BEFORE
    // the rejoin verdict fires — fall back to lastLifeMs (the life that just
    // ended) so a bot that survived a FULL ROUND and then hit the standard
    // post-reset rejoin-timeout still scores as a PASS. Before this, every
    // round reset on a real server cost each exit a 'silent' strike (rejoin
    // not ACKed = the server wants a fresh dial, which is normal there) and
    // the whole pool burned after 3 resets (~15 min).
    const livedMs = bot.spawnedAt ? Date.now() - bot.spawnedAt : (bot.lastLifeMs || 0);
    const verdict = exitKey ? (livedMs > 10000 ? 'pass' : ExitRegistry.classify(reason)) : null;
    if (exitKey) {
      this.exits.record(exitKey, verdict, livedMs > 10000 ? `lived ${Math.round(livedMs / 1000)}s` : reason);
    }
    if (verdict === 'identity') {
      const who = bot.clonedIdentity
        ? 'a DONOR machine identity — your browser may be in-game on the same identity (leave via MENU while the bots farm) or that donor is flagged; harvest another donor (join once in a different browser profile, or tools/warm.js)'
        : 'a SYNTHETIC machine identity — bots beyond donor capacity wear these and the server sweeps them (1008). Add donors (one browser join each) or run fewer bots (slider / --count)';
      this.log(`[pool] B${bot.id} 1008 Invalid session — the server rejected ${who}. The exit IP is NOT penalized for this.`);
    }
    if (reason === 'connect-failed' && bot.proxy) this._noteGatewayFail(bot.proxy);
    // backoff: quick deaths (kick/rate-limit cycles) grow the respawn delay
    // exponentially — hammering a flagged IP every ~2s only deepens the cooldown.
    // A life that lasted >10s resets the streak (the bot CAN live there).
    if (livedMs > 10000) {
      bot.failStreak = 0;
      // a real life also forgives the proxy's refusal history
      if (bot.proxy) this._proxyFails.delete(keyOf(bot.proxy));
    } else {
      bot.failStreak = (bot.failStreak || 0) + 1;
    }
    // v4.4.3b: the limbo ladder counts CONSECUTIVE no-world-after-confirm
    // deaths — any other death (a real in-game life ending) clears it.
    if (reason !== 'no-world-after-confirm') bot._limboStreak = 0;
    const respawn = () => {
      if (!this.running) return;
      // pre-auth refusals are IP verdicts, not frame problems: the IP either
      // hit its session cap (1013), is flagged (1008 no-challenge), or is
      // being challenge-throttled (2026-12-21: "no 7A within 5000ms" — v3.4.1
      // never counted these, so B3/B5/B7/B8 re-dialed the same dead-end proxy
      // every 5s through fail streak 5). Rotate + cool + count it.
      // v4.2.1: connect-failed-tls (origin refuses the exit's TLS handshake)
      // is a pre-auth IP verdict too — rotate off it with the same cooling
      if (/^(no-challenge|challenge-timeout|connect-failed-tls)/.test(reason) && this.proxies.length > 1) {
        const key = bot.proxy ? keyOf(bot.proxy) : '';
        if (key) {
          const fails = (this._proxyFails.get(key) || 0) + 1;
          this._proxyFails.set(key, fails);
          const cool = Math.min(900000, (/1013/.test(reason) ? 60000 : 120000) * Math.pow(2, fails - 1));
          this.unhealthy.set(key, Date.now() + cool);
          this._noteRefusal();
          this.log(`rotating ${bot.id === 0 ? 'B0' : `B${bot.id}`} to next proxy (pre-auth refusal #${fails} on ${key} — cooling ${Math.round(cool / 1000)}s)`);
        } else {
          this.log(`rotating ${bot.id === 0 ? 'B0' : `B${bot.id}`} to next proxy (pre-auth refusal)`);
        }
        const next = this._pickProxy();
        if (!next) { this._holdUntilExitFrees((p) => { bot.proxy = p; this._reviveBot(bot); }); return; } // every exit burned
        bot.proxy = next;
      }
      if (reason === 'connect-failed' && this.proxies.length > 1) {
        const key = bot.proxy ? keyOf(bot.proxy) : '';
        if (key) this.unhealthy.set(key, Date.now() + 60000);
        const next = this._pickProxy();
        if (!next) { this._holdUntilExitFrees((p) => { bot.proxy = p; this._reviveBot(bot); }); return; }
        bot.proxy = next;
        this.log(`rotating ${bot.id === 0 ? 'B0' : `B${bot.id}`} to next proxy`);
      }
      // v4.4.3b LIMBO ROTATION: a 2nd consecutive no-world-after-confirm on the
      // SAME exit means the exit's clearance/invite is not being honored (the
      // 2026-12-29 01:24 spiral: B0 limbo-looped on the DEGRADED exit for 6+
      // min because 'clean' never rotates). No strike, no long cooldown — just
      // take the next exit; the ladder keeps the pacing.
      if (reason === 'no-world-after-confirm' && (bot._limboStreak || 0) >= 2 && bot.proxy && this.proxies.length > 1) {
        const next = this._pickProxy();
        if (next && keyOf(next) !== keyOf(bot.proxy)) {
          this.log(`B${bot.id} limbo #${bot._limboStreak} on ${keyOf(bot.proxy)} — rotating exits (no strike; the ladder paces)`);
          bot.proxy = next;
        }
      }
      // v4.4.3b IDENTITY ROTATION: 5 consecutive limbos (~15+ min of ladder
      // pacing — beyond any observed inter-round lobby) = the server's
      // validator has this MACHINE on its list (fresh identity spawned
      // instantly at 01:45 while hammered identities stayed held across
      // exits + spacing). Underworld's lobbies hold EVERY join for up to
      // ~10 min (boundary gaps tonight: 309s → 583s → 524s → 940s) — the
      // threshold must sit above the longest lobby or every lobby churns
      // identities for nothing. The bot's NAME stays; only the 7d/7e machine
      // fingerprint changes.
      if (reason === 'no-world-after-confirm' && (bot._limboStreak || 0) >= 5) {
        try {
          const fp = require('./fp');
          const prev = (bot.identity && bot.identity.mx1) || '?';
          bot.identity = fp.rotateIdentity(bot.id, this.cfg);
          bot._limboStreak = 0;
          bot.failStreak = 0;
          this.log(`B${bot.id} limbo on machine ${prev} — NEW machine identity ${bot.identity.mx1} (the old one is server-remembered; the ladder restarts)`);
        } catch (e) { this.log(`B${bot.id} identity rotation failed: ${e.message}`); }
      }
      // a respawn is a fresh dial on the CURRENT exit too — when that exit
      // is burned (strikes crossed the line on THIS death), rotate instead
      if (bot.proxy && !this.exits.usable(keyOf(bot.proxy)) && this.proxies.length) {
        const next = this._pickProxy();
        if (!next) { this._holdUntilExitFrees((p) => { bot.proxy = p; this._reviveBot(bot); }); return; }
        this.log(`B${bot.id}'s exit ${keyOf(bot.proxy)} burned — rotating to ${keyOf(next)}`);
        bot.proxy = next;
      }
      // respawn in whatever join mode the slider says NOW (a bot that died
      // while over the live limit reconnects as a spectator)
      bot.joinMode = this._botJoinMode(bot.id);
      // a hold-mode bot that is UNDER the slider limit spawns itself right
      // after auth (so the slider keeps its promise across respawns)
      bot.autoSpawn = bot.joinMode === 'hold' && this.maxLive != null && bot.id < this.maxLive;
      // clone gate (v3.3.6: OFF by default — the dice are challenge-derived,
      // so a clone respawning while your browser plays is a legitimate second
      // tab). Set cloneHoldWhileBrowserInGame:true to restore the old
      // "dial only while the browser is out" experiment behavior.
      if (this.cfg.cloneHoldWhileBrowserInGame && this.cfg.cloneFP && Date.now() - (this.cfg._browserLastMouseTs || 0) < 4000) {
        if (!this._cloneHoldLogged) {
          this._cloneHoldLogged = true;
          this.log(`holding B${bot.id}'s respawn — your browser is in the game (leave via the MENU button for the cleanest test; ESC does not close the socket). It dials the moment you are out.`);
        }
        const hold = setInterval(() => {
          if (!this.running) { clearInterval(hold); return; }
          if (Date.now() - (this.cfg._browserLastMouseTs || 0) >= 4000) {
            clearInterval(hold);
            this.respawnTimers = this.respawnTimers.filter((x) => x !== hold);
            this._cloneHoldLogged = false;
            this.log(`respawning B${bot.id} (${bot.joinMode}${bot.autoSpawn ? ' +auto-spawn' : ''} — browser out of the game)`);
            bot.start();
          }
        }, 500);
        this.respawnTimers.push(hold);
        return;
      }
      // every reconnect is a fresh dial → per-IP gap + fleet pause apply
      const finalDelay = this._scheduleDial(bot.proxy, 0, () => {
        if (!this.running) return;
        this._reviveBot(bot);
      });
      if (finalDelay > 500) this.log(`B${bot.id}'s dial held ${Math.round(finalDelay / 100) / 10}s by the IP-pacing gate (per-IP gap / fleet pause)`);
    };
    const base = this.cfg.respawnDelayMs || [1000, 3000];
    const k = Math.min(bot.failStreak, 10);
    const f = Math.pow(1.8, k);
    let delay = Math.min(60000, randInt([Math.round(base[0] * f), Math.round(base[1] * f)]));
    // a 1008 fingerprint kick puts the IP in a connect-refusal cooldown
    // (observed 2026-12-17 22:47:59→22:48:13: 1013 refusals for >14s after
    // each kick, browser session unaffected) — retrying sooner just hammers
    // the flag and deepens it. Wait it out.
    if (/1008/.test(reason)) {
      // clone test runs: the fingerprint is the variable under test, not the
      // IP cooldown — a shorter floor (just past the observed ~14s refusal
      // window) keeps the debug loop fast. Real farms keep the 50s+ floor.
      const floor = this.cfg.cloneFP
        ? 20000
        : 50000 + 5000 * Math.min(bot.failStreak || 1, 8);
      delay = Math.min(90000, Math.max(delay, floor));
    }
    // 1013 "Connection temporarily unavailable" = the IP is at/near its
    // session cap or rate limit — retrying every 2-5s (the old default) is
    // what burned the whole pool in the 2026-12-17 09:02 run. Breathe.
    if (/no-challenge.*1013/.test(reason)) delay = Math.max(delay, 15000);
    // v3.4.4: the ~50s session-ghost window applies to PRE-AUTH refusals too
    // when the exit IP cannot rotate (test --proxy N pins the pool to ONE
    // proxy; --direct has no pool). 2026-12-21 23:44 run: stall death → 50s
    // wait ✓ → but the challenge-timeout respawns after it fired at +5.8s,
    // +8.4s, +13.1s — every re-dial into the ghost window both wastes the
    // attempt AND deepens the IP flag (proxy [3] never recovered that night).
    // With rotation available (fleet mode) the fresh IP sidesteps the window
    // and the 120s proxy cooldown does the pacing — floor only pinned exits.
    if (/^(no-challenge|challenge-timeout)/.test(reason) && this.proxies.length <= 1) {
      const floor = this.cfg.silentKickCooldownMs != null
        ? this.cfg.silentKickCooldownMs
        : 50000;
      delay = Math.min(120000, Math.max(delay, floor));
    }
    // SILENT-KILL SIGNATURE (2026-12-21 22:50-22:54 runs): a bot that got the
    // full handshake + 7A + world start and then had the world stream cut
    // ('stalled'), or authed but never received a world at all ('no-world'),
    // was killed by the server's post-auth validation — most recently a stale
    // e2 version-proof. The server then REMEMBERS the dead session: an
    // immediate re-dial from the same IP gets ghosted (no 7A / no world —
    // observed at +1.9s..+12s) while a ~50s gap recovers fully (22:53:51
    // direct run spawned fine 57s after a stall). Re-dialing into the ghost
    // window both wastes the attempt AND deepens the IP flag (proxy [3]
    // 38.154.185.97: every dial after its first stall + rapid retries got
    // pre-auth ghosted for the rest of the session).
    // v4.4.3: 'no-world-after-confirm' (the round-reset swallow) gets the SAME
    // ~50s floor — NOT because the exit is flagged (it is not; classification
    // stays 'clean', no strike), but because Underworld's reset window +
    // post-stall ghost window are both ~45-90s. Verified live 2026-12-29
    // 00:52-00:59: redials at 2-3s intervals stayed 7c-confirmed-but-no-world
    // for 5+ minutes (each rapid redial deepens the IP flag), while ONE dial
    // after a 90s cooldown spawned in 48ms. Breathe once, land in the new round.
    if (reason === 'stalled' || reason === 'no-world' || reason === 'no-world-after-confirm') {
      let floor = this.cfg.silentKickCooldownMs != null
        ? this.cfg.silentKickCooldownMs
        : 50000;
      let cap = 120000;
      // v4.4.3 ESCALATING BACKOFF for the round-reset limbo: the limbo only
      // clears after ~90-120s of TOTAL silence (every new attempt re-arms it —
      // verified live 2026-12-29: fixed 50-60s spacing kept both bots
      // 7c-confirmed-but-no-world for 6+ min across exit rotations, while one
      // dial after ~135s of silence spawned in 48ms). Escalate per fail
      // streak: 60s → 120s → 180s → 240s cap.
      if (reason === 'no-world-after-confirm') {
        // v4.4.3b: failStreak is reset by the PASS verdict (the 309s previous
        // life makes every limbo death a pass) — count LIMBO attempts
        // separately. Ladder starts at 90s (60s spacing re-armed the limbo
        // all night; ~135s of total silence cleared it): 90 → 150 → 210 → 240.
        const ls = (bot._limboStreak = (bot._limboStreak || 0) + 1);
        floor = Math.min(240000, 90000 + 60000 * (ls - 1));
        cap = 240000;
      }
      delay = Math.min(cap, Math.max(delay, floor));
    }
    const t = setTimeout(() => {
      this.respawnTimers = this.respawnTimers.filter((x) => x !== t); // no unbounded id array
      respawn();
    }, delay);
    this.respawnTimers.push(t);
    this.emit('log', `[B${bot.id}] died after ${livedMs}ms alive (${reason}) — respawn in ${delay}ms${bot.failStreak ? ` (fail streak ${bot.failStreak})` : ''}`);
  }

  stopBots(clearUrl = true) {
    for (const t of this.respawnTimers) clearTimeout(t);
    this.respawnTimers = [];
    for (const b of this.bots) b.destroy();
    this.bots = [];
    this._claims.clear(); // v4.3.2: no pending dial survives a stop
    this.running = false;
    if (clearUrl) this.gameUrl = null;
    this.emit('log', 'bots stopped');
  }

  // ---------------------------------------------------------------- live-count control (hold mode / slider)
  /*
   * The slider — what it actually does (asked & answered):
   *   · moving it UP spawns bots — GRADUALLY (spawnStaggerMs apart), one by one
   *   · moving it DOWN despawns the excess bots back to SPECTATE — they do NOT
   *     disconnect (sockets stay, ready to re-spawn instantly), and the
   *     despawns are staggered too (despawnStaggerMs) — N bots freezing in the
   *     same millisecond is its own herd tell
   *   · bots that are socket-dead when you move up get a full reconnect —
   *     routed through the per-IP gate so a slider wiggle can never burst dials
   */
  setMaxLive(n) {
    const total = this.bots.length || this.totalWanted();
    const v = Math.max(0, Math.min(total, n | 0));
    if (v === this.maxLive) return v;
    this.maxLive = v;
    this.log(`live-bot target set to ${v}`);
    const [slo, shi] = this.cfg.spawnStaggerMs != null ? this.cfg.spawnStaggerMs : [800, 1600];
    const [dlo, dhi] = this.cfg.despawnStaggerMs != null ? this.cfg.despawnStaggerMs : [300, 800];
    let up = 0; let down = 0;
    for (let i = 0; i < this.bots.length; i++) {
      const b = this.bots[i];
      if (b.retired) continue; // v4.0.2: parked over-capacity bots ignore the slider
      if (i < v) {
        if (b.state === 'spawned') continue;
        const k = up++;
        if (b.state === 'dead') {
          // reconnect + spawn once authed — a fresh dial, respect the gates
          this._scheduleDial(b.proxy, k === 0 ? 0 : randInt([slo, shi]), () => {
            if (!this.running) return;
            b.failStreak = 0;
            b.joinMode = this._botJoinMode(b.id);
            b.autoSpawn = b.joinMode !== 'instant';
            b.start();
          });
        } else {
          setTimeout(() => { if (b.state !== 'spawned') b.spawn(); }, k === 0 ? 0 : randInt([slo, shi]));
        }
      } else if (b.state === 'spawned' || b.state === 'respawning') {
        const k = down++;
        setTimeout(() => { if (b.state === 'spawned' || b.state === 'respawning') b.despawn(); }, k === 0 ? 0 : randInt([dlo, dhi]));
      }
    }
    if (up || down) this.log(`slider: ${up} bot(s) spawning over ~${Math.round(((up > 1 ? up - 1 : 0) * (slo + shi)) / 2 / 100) / 10}s, ${down} despawning (staying connected as spectators)`);
    return v;
  }

  spawnAll() {
    // SPAWN button (v3.4.0): same semantics as v3.3.6 — alive stay, spectating
    // bots late-join, cell-dead bots rejoin on their socket, socket-dead bots
    // reconnect — but the actions are STAGGERED (spawnStaggerMs): spawning a
    // whole farm in one millisecond is a herd tell, exactly like connect
    // bursts. Reconnects additionally respect the per-IP dial gate.
    for (const t of [...this.respawnTimers]) clearTimeout(t);
    this.respawnTimers = [];
    this.maxLive = this.bots.length;
    const retired = this.bots.filter((b) => b.retired).length;
    if (retired) {
      const donors = (Array.isArray(this.cfg._browserFPs) ? this.cfg._browserFPs.length : 0) || 1;
      this.log(`[pool] ${retired} bot(s) are retired (donor capacity ${donors}) — spawn-all will not re-arm them; harvest donors to grow the farm`);
    }
    const [lo, hi] = this.cfg.spawnStaggerMs != null ? this.cfg.spawnStaggerMs : [800, 1600];
    let alive = 0; let pending = 0;
    for (const b of this.bots) {
      if (b.state === 'spawned') { alive++; continue; }
      const k = pending++;
      const wanted = k === 0 ? 0 : randInt([lo, hi]);
      if (b.state === 'dead') {
        this._scheduleDial(b.proxy, wanted, () => {
          if (b.state !== 'dead') return; // something already brought it back
          b.failStreak = 0;
          b.joinMode = this._botJoinMode(b.id);
          b.autoSpawn = b.joinMode !== 'instant'; // reconnect AND spawn once authed
          b.start();
        });
      } else {
        setTimeout(() => { if (b.state !== 'spawned') b.spawn(); }, wanted);
      }
    }
    const sum = `${alive} alive, ${pending} joining over ~${Math.round(((pending > 1 ? pending - 1 : 0) * (lo + hi)) / 2 / 100) / 10}s`;
    this.log(`spawn all → ${sum}`);
    return sum;
  }

  despawnAll() {
    // staggered too — the whole farm dropping to spectate in one tick is a tell
    const [lo, hi] = this.cfg.despawnStaggerMs != null ? this.cfg.despawnStaggerMs : [300, 800];
    let n = 0;
    for (const b of this.bots) {
      if (b.state === 'spawned' || b.state === 'respawning') {
        const k = n++;
        setTimeout(() => { if (b.state === 'spawned' || b.state === 'respawning') b.despawn(); }, k === 0 ? 0 : randInt([lo, hi]));
      }
    }
    this.maxLive = 0;
    this.log(`despawn all → ${n} bot(s) back to spectate (staggered ${lo}-${hi}ms — sockets stay open)`);
    return n;
  }

  // ---------------------------------------------------------------- control
  setMouse(x, y) { for (const b of this.bots) b.setMouse(x, y); }

  splitAll() {
    const [lo, hi] = this.cfg.splitStaggerMs || [45, 70];
    for (const b of this.bots) setTimeout(() => b.split(), randInt([lo, hi]));
    this.emit('log', `split command → ${this.aliveCount()} bot(s)`);
  }

  feed(down) {
    for (const b of this.bots) setTimeout(() => (down ? b.feedDown() : b.feedUp()), randInt([0, 25]));
    this.emit('log', `feed ${down ? 'start' : 'stop'} → ${this.aliveCount()} bot(s)`);
  }

  aliveCount() { return this.bots.filter((b) => b.state === 'spawned').length; }
  observingCount() { return this.bots.filter((b) => b.state === 'observing').length; }

  status() {
    const ec = this.exits.counts();
    return {
      running: this.running,
      gameUrl: this.gameUrl,
      profile: this.profile,
      joinMode: this.joinMode,
      maxLive: this.maxLive,
      total: this.bots.length,
      alive: this.aliveCount(),
      ingame: this.bots.filter((b) => b.inWorld && b.inWorld()).length,
      observing: this.observingCount(),
      connected: this.bots.filter((b) => b.state !== 'idle' && b.state !== 'dead' && b.state !== 'connecting').length,
      proxies: this.proxies.length,
      proxyPool: { main: this.mainProxies.length, extra: this.fileProxies.length },
      exits: { warm: ec.warm, cold: ec.cold, degraded: ec.degraded, burned: ec.burned },
      fleetPausedMs: Math.max(0, this._fleetPausedUntil - Date.now()),
      bots: this.bots.map((b) => ({ id: b.id, name: b.name, state: b.state, ingame: !!(b.inWorld && b.inWorld()), confirmed: !!(b._7cSeenEver || b._7cSeen), via: b.proxy ? `${b.proxy.host}:${b.proxy.port}` : 'direct', frames: b.stats.framesRx, world: b.stats.worldRx, deaths: b.stats.deaths, streak: b.failStreak || 0 })),
    };
  }
}

module.exports = { BotManager, parseProxy, parseProxies, loadProxyFile };
