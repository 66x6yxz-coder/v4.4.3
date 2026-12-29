'use strict';
/*
 * lib/exits.js — v4.0.0 exit health registry: the "burned IP" system.
 *
 * The ask, in one line: a dead exit costs ONE probe, then the farm moves on —
 * it never blocks on, or retries, a burned IP.
 *
 * States (persisted in exits.json, keyed by proxy SESSION — host:port[@user]):
 *   cold      new/untested — usable, lowest priority
 *   warming   (reserved for tools/warm.js — a real browser join is in flight)
 *   warm      a bot lived >10s through this exit — the proven-good path
 *   degraded  was warm, took a strike (ghost/refusal) — suspect, used last
 *   burned    MAX_STRIKES (default 3) — quarantined, NEVER auto-retried.
 *             Reset only via `node server.js exits --reset <key|all>`.
 *
 * Verdicts (classified from the bot's death reason — see classify()):
 *   pass        lived >10s            → strikes cleared, state warm
 *   preauth     1006/1013/no-7A       → strike 1  (IP flag / rate limit)
 *   identity    1008 Invalid session  → NO strike — the server rejected the
 *               bot's MACHINE IDENTITY (synthetic mx, or the donor is hot
 *               because your browser is in-game on it). NOT the exit's fault:
 *               burning the exit for it burned healthy IPs in the 12:56 run.
 *   silent      stalled / no-world    → strike 1  (post-auth ghost)
 *   proxyfail   connect-failed        → NO strike — the GATEWAY port refused
 *               or stalled the tunnel (congestion / per-account concurrent
 *               CONNECT cap), not the exit IP. The manager cools the gateway.
 *   clean       user-initiated close  → no strike (updates lastSeen)
 *   exitblocked gateway can't reach game ports → burned IMMEDIATELY
 *
 * Scheduling (pick()): warm first (least-recently-used), then cold
 * (round-robin), then degraded (least strikes). Burned exits are invisible
 * to the scheduler. If EVERYTHING is burned the manager holds all dials and
 * says why — the pool is never hammered while empty.
 *
 * Exit-IP resolution: gateway providers (geekproxy shape: one host, one port
 * per sticky session) mean host:port is a SESSION, not an IP. On boot the
 * registry asks ip-api.com through each entry (max 20, 1.6s apart, entries
 * with a fresh (<12h) answer skipped) and records the real exit IP + org, so
 * two sessions that land on the same IP are visible, and "burned" lists read
 * as actual IPs. Non-fatal: no curl / no route → entry just stays key-only.
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const STATES = ['cold', 'warming', 'warm', 'degraded', 'burned'];
const HISTORY_CAP = 20;
const GEO_URL = 'http://ip-api.com/json/?fields=status,query,countryCode,isp,org,as';

function now() { return Date.now(); }

/*
 * shortKey(key) — registry keys are `host:port@username`, and geekproxy
 * usernames are long dash-token lists:
 *   <user>-package-standard-country-de-pool-2-mode-fast-session-abc123-time-120
 * What actually identifies an exit to a human is gateway + country + pool +
 * session id, so render that in the table (and accept it in --reset). Foreign
 * formats fall back to a truncated key with an ellipsis.
 */
function shortKey(key) {
  if (!key) return '';
  if (key.length <= 44) return key;
  const at = key.indexOf('@');
  if (at < 0) return key.slice(0, 42) + '…';
  const tok = key.slice(at + 1).split('-');
  const val = (name) => { const i = tok.indexOf(name); return i >= 0 && i + 1 < tok.length ? tok[i + 1] : ''; };
  const cc = val('country'), pool = val('pool'), sess = val('session');
  const bits = [cc, pool ? 'p' + pool : '', sess].filter(Boolean);
  return bits.length ? `${key.slice(0, at)} ${bits.join(' ')}` : `${key.slice(0, 42)}…`;
}

function keyOf(p) {
  if (!p) return 'direct';
  const k = `${p.host}:${p.port}`;
  return p.username ? `${k}@${p.username}` : k;
}

class ExitRegistry {
  constructor(cfg = {}, log = (() => {})) {
    this.log = log;
    this.file = typeof cfg.exitsFile === 'string' && cfg.exitsFile
      ? cfg.exitsFile
      : path.join(process.cwd(), 'exits.json');
    this.maxStrikes = cfg.exitMaxStrikes != null ? cfg.exitMaxStrikes | 0 : 3;
    this.strikeWindowMs = cfg.exitStrikeWindowMs != null ? cfg.exitStrikeWindowMs : 30 * 60 * 1000;
    this.warmTtlMs = cfg.exitWarmTtlMs != null ? cfg.exitWarmTtlMs : 20 * 60 * 1000;   // warm → degraded
    this.degradedTtlMs = cfg.exitDegradedTtlMs != null ? cfg.exitDegradedTtlMs : 20 * 60 * 1000; // degraded → cold
    this.resolveExits = cfg.resolveExits !== false;
    this.ipFreshMs = 12 * 60 * 60 * 1000;
    this.exits = new Map(); // key -> rec
    this._cursor = 0;       // cold round-robin
    this._saveTimer = null;
    this._skipLogged = new Set(); // burn-skip notices said once per key per run
    this.load();
  }

  // ------------------------------------------------------------- persistence
  load() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      const src = raw && raw.exits ? raw.exits : {};
      for (const [k, v] of Object.entries(src)) {
        if (!v || !STATES.includes(v.state)) continue;
        this.exits.set(k, {
          state: v.state, strikes: v.strikes | 0,
          lastPassAt: v.lastPassAt || 0, lastDialAt: v.lastDialAt || 0,
          lastStrikeAt: v.lastStrikeAt || 0, lastSeenAt: v.lastSeenAt || 0,
          degradedAt: v.degradedAt || 0,
          burnReason: v.burnReason || null, burnedAt: v.burnedAt || 0,
          exitIp: v.exitIp || null, exitOrg: v.exitOrg || null, exitIpAt: v.exitIpAt || 0,
          dials: v.dials | 0, passes: v.passes | 0,
          history: Array.isArray(v.history) ? v.history.slice(-HISTORY_CAP) : [],
          created: v.created || now(),
        });
      }
    } catch { /* first run / corrupt: start clean */ }
  }

  save() {
    if (this._saveTimer) return;
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      this.flush();
    }, 1500);
    if (this._saveTimer.unref) this._saveTimer.unref();
  }

  // synchronous write — also used by the CLI (`node server.js exits`), where
  // the debounced timer would never fire before process exit
  flush() {
    if (this._saveTimer) { clearTimeout(this._saveTimer); this._saveTimer = null; }
    try {
      const exits = {};
      for (const [k, v] of this.exits) exits[k] = v;
      fs.writeFileSync(this.file, JSON.stringify({ version: 1, savedAt: now(), exits }, null, 2));
      return true;
    } catch (e) { this.log(`[exits] save failed: ${e.message}`); return false; }
  }

  // ------------------------------------------------------------- lifecycle
  ensure(proxies) {
    let fresh = 0;
    for (const p of proxies || []) {
      const k = keyOf(p);
      if (!this.exits.has(k)) {
        this.exits.set(k, {
          state: 'cold', strikes: 0, lastPassAt: 0, lastDialAt: 0, lastStrikeAt: 0,
          lastSeenAt: 0, degradedAt: 0, burnReason: null, burnedAt: 0,
          exitIp: null, exitOrg: null, exitIpAt: 0, dials: 0, passes: 0,
          history: [], created: now(),
        });
        fresh++;
      }
    }
    if (fresh) this.save();
    return fresh;
  }

  rec(key) { return this.exits.get(key) || null; }

  // freshen state table: warm→degraded→cold by age (lazy, called from pick)
  refresh() {
    const t = now();
    for (const r of this.exits.values()) {
      if (r.state === 'warm' && r.lastPassAt && t - r.lastPassAt > this.warmTtlMs + this.degradedTtlMs) {
        r.state = 'cold'; r.degradedAt = 0; this._hist(r, 'decay', 'warm→cold (no pass in 40min)');
      } else if (r.state === 'warm' && r.lastPassAt && t - r.lastPassAt > this.warmTtlMs) {
        r.state = 'degraded'; r.degradedAt = t; this._hist(r, 'decay', 'warm→degraded (no pass in 20min)');
      } else if (r.state === 'degraded' && r.degradedAt && t - r.degradedAt > this.degradedTtlMs) {
        r.state = 'cold'; r.degradedAt = 0; this._hist(r, 'decay', 'degraded→cold (idle another 20min)');
      }
    }
  }

  _hist(r, verdict, info) {
    r.history.push({ t: now(), v: verdict, info: String(info || '').slice(0, 120) });
    if (r.history.length > HISTORY_CAP) r.history.splice(0, r.history.length - HISTORY_CAP);
  }

  noteDial(key) {
    const r = this.rec(key); if (!r) return;
    r.lastDialAt = now(); r.dials++; r.lastSeenAt = now();
    this.save();
  }

  /*
   * record(key, verdict, info) — the single entry point for verdicts.
   * Returns the record after the transition (null when the key is unknown).
   */
  record(key, verdict, info) {
    const r = this.rec(key);
    if (!r) return null;
    r.lastSeenAt = now();
    switch (verdict) {
      case 'pass':
        r.strikes = 0; r.state = 'warm'; r.lastPassAt = now(); r.passes++;
        r.burnReason = null; r.degradedAt = 0;
        this._hist(r, 'pass', info);
        break;
      case 'clean':
        this._hist(r, 'clean', info);
        break;
      // v4.0.1: identity + proxyfail are NOT exit strikes.
      //   identity (1008): the server rejected the bot's machine identity —
      //     synthetic mx or a hot donor. The exit IP is innocent (12:56 run:
      //     healthy exits got burned for it within 40s).
      //   proxyfail (connect-failed): the GATEWAY port refused/stalled the
      //     tunnel — congestion or a per-account concurrent-CONNECT cap.
      //     The manager tracks + cools gateways; the exit just gets history.
      case 'identity':
      case 'proxyfail':
        this._hist(r, verdict, info || '');
        break;
      case 'exitblocked':
        r.state = 'burned'; r.burnReason = `exit-blocked: ${info || 'gateway cannot reach the game port'}`;
        r.burnedAt = now(); r.strikes = this.maxStrikes;
        this._hist(r, 'burned', r.burnReason);
        this.log(`[exits] ${key} BURNED immediately — ${r.burnReason} (gateway-side filter; resetting won't help, the exit simply cannot reach the game port)`);
        break;
      case 'preauth': case 'silent': {
        const w = 1;
        // strikes age off inside the window: a single bad night must not
        // permanently burn an exit that was fine for hours afterwards
        if (r.lastStrikeAt && now() - r.lastStrikeAt > this.strikeWindowMs) r.strikes = 0;
        r.strikes += w; r.lastStrikeAt = now();
        this._hist(r, verdict, `${info || ''} (+${w} strike → ${r.strikes}/${this.maxStrikes})`);
        if (r.state === 'burned') break; // already quarantined — history only
        if (r.state === 'warm') { r.state = 'degraded'; r.degradedAt = now(); }
        if (r.strikes >= this.maxStrikes) {
          r.state = 'burned';
          r.burnReason = `${verdict}: ${info || ''} (${r.strikes} strikes)`;
          r.burnedAt = now();
          this.log(`[exits] ${key} BURNED — ${r.burnReason}. It is quarantined (no auto-retry). Reset: node server.js exits --reset ${key}`);
        }
        break;
      }
      default: break;
    }
    this.save();
    return r;
  }

  usable(key) {
    const r = this.rec(key);
    return !r || r.state !== 'burned'; // unknown keys (direct) are always usable
  }

  hasUsable(keys) {
    const list = keys && keys.length ? keys : [...this.exits.keys()];
    if (!list.length) return true; // direct mode: no pool to burn
    return list.some((k) => this.usable(k));
  }

  /*
   * pick(candidates) — candidates: array of proxy objects with a `.load` hint.
   * Preference: warm (LRU) → cold (round-robin) → degraded (least strikes).
   * Burned exits never return. Returns a proxy or null when all burned.
   */
  pick(candidates) {
    if (!candidates || !candidates.length) return candidates && candidates.length ? candidates[0] : null;
    this.refresh();
    const pool = [];
    for (const c of candidates) {
      const r = this.rec(keyOf(c));
      if (r && r.state === 'burned') {
        if (!this._skipLogged.has(keyOf(c))) {
          this._skipLogged.add(keyOf(c));
          this.log(`[exits] ${shortKey(keyOf(c))} skipped — BURNED (${r.burnReason || '3 strikes'}). The farm will not dial it again (node server.js exits --reset ${shortKey(keyOf(c))} to re-queue)`);
        }
        continue;
      }
      pool.push({ c, r });
    }
    if (!pool.length) return null;
    const grade = ({ r }) => (r && r.state === 'warm' ? 0 : (!r || r.state === 'cold' || r.state === 'warming') ? 1 : 2); // degraded last
    const minG = Math.min(...pool.map(grade));
    const tier = pool.filter((e) => grade(e) === minG);
    let chosen;
    if (minG === 0) {
      // WARM: pure least-recently-used — the exit that has been idle the
      // longest goes first (spreads the load by itself; no cursor needed)
      tier.sort((a, b) => (a.r.lastDialAt || 0) - (b.r.lastDialAt || 0));
      chosen = tier[0];
    } else if (minG === 2) {
      // DEGRADED (last resort): fewest strikes first, then LRU
      tier.sort((a, b) => ((a.r.strikes || 0) - (b.r.strikes || 0)) || ((a.r.lastDialAt || 0) - (b.r.lastDialAt || 0)));
      chosen = tier[0];
    } else {
      // COLD: round-robin — every untested exit gets its probe turn
      chosen = tier[this._cursor++ % tier.length];
    }
    this.noteDial(keyOf(chosen.c));
    return chosen.c;
  }

  // ------------------------------------------------------------- reporting
  counts() {
    const out = { cold: 0, warming: 0, warm: 0, degraded: 0, burned: 0, unknown: 0 };
    for (const r of this.exits.values()) out[r.state] = (out[r.state] || 0) + 1;
    return out;
  }

  table() {
    this.refresh();
    const rows = [];
    for (const [k, r] of this.exits) {
      const ago = (ts) => (ts ? `${Math.round((now() - ts) / 60000)}m` : '—');
      rows.push({
        key: k, state: r.state, strikes: `${r.strikes}/${this.maxStrikes}`,
        exitIp: r.exitIp || '?', org: (r.exitOrg || '').slice(0, 28) || '?',
        lastPass: ago(r.lastPassAt), lastStrike: ago(r.lastStrikeAt),
        dials: r.dials, passes: r.passes,
        reason: r.state === 'burned' ? (r.burnReason || '').slice(0, 60) : (r.history.length ? r.history[r.history.length - 1].info.slice(0, 60) : ''),
      });
    }
    return rows;
  }

  printTable() {
    const rows = this.table();
    if (!rows.length) { console.log('no exits registered yet (start the hub once with a proxy pool)'); return; }
    const c = this.counts();
    console.log(`exits: ${c.warm} warm · ${c.cold} cold · ${c.degraded} degraded · ${c.burned} burned  (${this.file})`);
    const pad = (s, n) => String(s == null ? '' : s).slice(0, n - 1).padEnd(n);
    console.log(`${pad('KEY', 46)}${pad('STATE', 10)}${pad('STRIKES', 8)}${pad('EXIT IP', 17)}${pad('ORG', 28)}${pad('PASS', 6)}${pad('STRIKE', 7)}${pad('D/P', 8)}REASON`);
    for (const r of rows) {
      console.log(`${pad(shortKey(r.key), 46)}${pad(r.state.toUpperCase(), 10)}${pad(r.strikes, 8)}${pad(r.exitIp, 17)}${pad(r.org, 28)}${pad(r.lastPass, 6)}${pad(r.lastStrike, 7)}${pad(`${r.dials}/${r.passes}`, 8)}${r.reason}`);
    }
    if (c.burned) console.log('\nreset a burned exit with:  node server.js exits --reset <key|prefix|all>');
  }

  reset(pattern) {
    let n = 0;
    for (const [k, r] of this.exits) {
      const sk = shortKey(k);
      if (pattern === 'all' || k === pattern || k.startsWith(pattern) || sk === pattern || sk.startsWith(pattern)) {
        r.state = 'cold'; r.strikes = 0; r.burnReason = null; r.burnedAt = 0; r.lastStrikeAt = 0; r.degradedAt = 0;
        this._hist(r, 'reset', `manual reset (${pattern})`);
        n++;
      }
    }
    this.save();
    return n;
  }

  // ------------------------------------------------------------- exit-IP view
  /*
   * resolve(proxies) — ask ip-api.com through each entry what the real exit
   * IP/org is. Spaced 1.6s (ip-api free tier 45/min), capped 20/boot, entries
   * with a <12h-old answer skipped. All failures are silent (key-only mode).
   * Returns a promise (never rejects) so the caller can fire-and-forget.
   */
  resolve(proxies) {
    if (!this.resolveExits) return Promise.resolve(0);
    const todo = (proxies || []).filter((p) => {
      const r = this.rec(keyOf(p));
      return !r || !r.exitIp || now() - (r.exitIpAt || 0) > this.ipFreshMs;
    }).slice(0, 20);
    if (!todo.length) return Promise.resolve(0);
    const one = (p) => {
      const kinds = p.protocol === 'auto' || !p.protocol ? ['socks5h', 'http']
        : [p.protocol.startsWith('socks') ? `${p.protocol}h` : p.protocol];
      for (const kind of kinds) {
        const args = ['-s', '-S', '--max-time', '12', '--proxy', `${kind}://${p.host}:${p.port}`, GEO_URL];
        if (p.username) args.splice(2, 0, '--proxy-user', `${p.username}:${p.password || ''}`);
        let out = '';
        try {
          const r = spawnSync('curl', args, { encoding: 'utf8', timeout: 16000 });
          out = (r.stdout || '') + (r.stderr || '');
          if (r.error) continue;
        } catch { continue; }
        const i = out.indexOf('{');
        if (i < 0) continue;
        try {
          const g = JSON.parse(out.slice(i));
          if (g && g.status === 'success') return g;
        } catch { /* try next kind */ }
      }
      return null;
    };
    return new Promise((resolve) => {
      let done = 0;
      const step = () => {
        if (done >= todo.length) return resolve(done);
        const p = todo[done++];
        const g = one(p);
        const r = this.rec(keyOf(p));
        if (g && r) {
          const changed = r.exitIp && r.exitIp !== g.query;
          r.exitIp = g.query; r.exitOrg = g.org || g.isp || ''; r.exitIpAt = now();
          this._hist(r, 'ip', `exit ${g.query} (${(g.org || g.isp || '').slice(0, 32)})${changed ? ' — DRIFTED (was ' + r.exitIp + ')' : ''}`);
          if (changed) {
            // sticky session drifted to a new IP: warmth was earned by the OLD
            // exit — reset it, the new IP is unproven
            r.state = 'cold'; r.strikes = 0; r.lastPassAt = 0;
            this.log(`[exits] ${keyOf(p)} drifted to a NEW exit IP (${g.query}) — warmth reset to cold (the old IP earned it, not this one)`);
          }
          this.save();
        }
        setTimeout(step, 1600);
      };
      step();
    });
  }

  // ------------------------------------------------------------- classification
  /*
   * classify(reason) — death reason string → registry verdict.
   * Kept in one place so the mapping can evolve with new server behavior.
   *   no-challenge (closed 1006 …)   → preauth    (IP refused before auth)
   *   no-challenge (closed 1013 …)   → preauth    (per-IP rate/session cap)
   *   challenge-timeout              → preauth    (no 7A in 5s)
   *   ws-closed 1008 … Invalid …     → identity   (machine-identity rejection:
   *                                     synthetic mx or a hot donor — the exit
   *                                     is NOT at fault, no strike)
   *   stalled / no-world             → silent     (post-auth ghost)
   *   died-f0                        → clean      (in-game cell death is normal)
   *   connect-failed                 → proxyfail  (gateway congestion — the
   *                                     manager cools the GATEWAY, exit spared)
   */
  static classify(reason) {
    const s = String(reason || '');
    if (/^no-challenge/.test(s)) return 'preauth';      // 1006 IP flag / 1013 rate cap
    if (/^challenge-timeout/.test(s)) return 'preauth'; // no 7A in 5s
    if (/^ws-closed 1008/.test(s) || /Invalid session/i.test(s)) return 'identity';
    if (s === 'stalled' || s === 'no-world') return 'silent';
    if (s === 'no-world-after-confirm') return 'clean'; // v4.4.3 zombie-guard: 7c arrived, the round-reset window just swallowed the join — the EXIT is fine, redial fast (the 50s silent cooldown must NOT apply; observed live on Underworld 00:32, no kick, no flag)
    if (s === 'respawn-timeout') return 'silent';       // rejoin ghosted — session was killed
    if (/^died-f0/.test(s) || /^cell-/.test(s)) return 'clean'; // normal in-game death
    if (/^no-tunnel/.test(s)) return 'clean';           // hub-side config, not the exit
    if (/^connect-failed-tls/.test(s)) return 'preauth'; // v4.2.1: origin refused the exit's TLS handshake (curl:35 through a live tunnel) — the EXIT is flagged, not the gateway
    if (/^connect-failed/.test(s)) return 'proxyfail';  // infrastructure
    if (/^ws-closed/.test(s)) return 'silent';          // post-auth close with no verdict text
    if (/^destroy|^stopping/.test(s)) return 'clean';
    return 'silent'; // unknown deaths are conservative strikes — better safe
  }
}

module.exports = { ExitRegistry, keyOf, shortKey };
