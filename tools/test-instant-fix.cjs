#!/usr/bin/env node
'use strict';
/*
 * scripts/test-instant-fix.cjs — regression test for the v3.4.4 instant-mode
 * 7A fix (the 7.5s-stall killer).
 *
 * Reproduces the EXACT live ordering observed 2026-12-21 23:44
 * (test --proxy 3, build 000db29a):
 *   connect → bot TX f0 05 + 47 + 00 join (instant, pre-auth)
 *           → server streams 0x02 world (+59ms after join)  ← world BEFORE 7A
 *           → server sends 7A challenge  (+197ms after join)
 *           (v3.4.3 bug: bot state was 'spawned' → the guard silently ignored
 *            the 7A; no 7B/e2/7d/7e/68 ever went out and the server ghosted
 *            the session ~1s later — the famous "+7.5s world stream stalled")
 *
 * The mock server below plays the live role; the harness drives one Bot
 * against it and asserts the FULL auth chain gets answered and the session
 * is still spawned (world flowing) at +9s — past the 6.5s stall watchdog.
 *
 * Usage: node scripts/test-instant-fix.cjs [path-to-lib-dir]
 *   (defaults to ../gta-botts-3.4.4/lib — pass ../gta-botts-3.4.3/lib to
 *    watch the OLD bug reproduce)
 */

const http = require('http');
const path = require('path');
const fs = require('fs');

// ws from the 3.4.4 tree (works whether the harness runs from scripts/ or
// from a copy inside the repo's tools/)
const TREE = fs.existsSync(path.join(__dirname, '..', 'lib', 'bot.js'))
  ? path.join(__dirname, '..')
  : path.join(__dirname, '..', 'gta-botts-3.4.5');
const WS_ROOT = path.join(TREE, 'node_modules', 'ws');
const { WebSocketServer } = require(WS_ROOT);

const NO7C = process.argv.includes('--no7c');
const libArg = process.argv.slice(2).find((a) => !a.startsWith('--'));
const libDir = libArg
  ? path.resolve(libArg)
  : path.join(TREE, 'lib');
const C = require(path.join(libDir, 'crypto'));
const { Bot } = require(path.join(libDir, 'bot'));

const PORT = 9187;
const t0 = Date.now();
const el = () => `${String(Math.round(Date.now() - t0)).padStart(5)}ms`;

// ---------------- mock gota server (live 23:44 ordering) ----------------
const server = http.createServer(() => {});
const wss = new WebSocketServer({ server });

const seen = { join: false, sevenB: null, e2: null, sevenD: null, e5: false, sevenE: null, stat68: false, got7c: false, mouse: 0, worldFrames: 0 };
let challenge = null;
let worldTimer = null;
let lastMx = null; // mx from the bot's 7d — for the 7e s cross-check

wss.on('connection', (sock) => {
  sock.on('message', (data) => {
    const buf = Buffer.from(data);
    const op = buf[0];
    switch (op) {
      case 0x00:
        seen.join = true;
        console.log(`[${el()}] server: RX 00 join (pre-auth) — starting 0x02 world BEFORE the 7A (live 23:44 ordering)`);
        setTimeout(() => {
          let wfErr = 0;
          const wf = () => { try { sock.send(Buffer.from([0x02, 0x00, 0x00, 0x00, 0x00])); seen.worldFrames++; } catch (e) { if (wfErr++ < 2) console.log(`[world send error: ${e.message}]`); } };
          wf(); // FIRST world frame ~59ms after the join — BEFORE the 7A (the live ordering; setInterval alone would not fire until +300ms)
          worldTimer = setInterval(wf, 300);
          setTimeout(() => {
            challenge = C.buildSynthetic7A(Math.random);
            console.log(`[${el()}] server: TX 7A challenge (world already streaming — the v3.4.3 killer moment)`);
            sock.send(challenge);
          }, 140);
        }, 50);
        break;
      case 0x7b: {
        const ok = C.solve7B(challenge).answer === buf.toString('ascii', 12, 12 + buf.readUInt16LE(10));
        seen.sevenB = ok;
        console.log(`[${el()}] server: RX 7B — ${ok ? 'VALID (bit-exact)' : 'INVALID'}`);
        break;
      }
      case 0xe2: {
        const digest = buf.toString('ascii', 3, 35);
        const ok = digest === C.e2Digest(challenge, 'camlan');
        seen.e2 = ok;
        console.log(`[${el()}] server: RX e2 "${digest}" — ${ok ? 'VALID (current key)' : 'INVALID (stale key!)'}`);
        break;
      }
      case 0x7d: {
        try {
          const json = JSON.parse(C.decrypt7d(buf.subarray(3, 3 + buf.readUInt16LE(1)), challenge));
          lastMx = json.mx;
          const ok = json.salt === (C.parse7A(challenge).t3 | 0);
          seen.sevenD = ok;
          console.log(`[${el()}] server: RX 7d ${buf.length}B — salt==t3 ${ok ? 'OK' : 'MISMATCH'} (mx=${json.mx})`);
        } catch (e) { seen.sevenD = false; console.log(`[${el()}] server: RX 7d undecryptable: ${e.message}`); }
        sock.send(Buffer.from([0x47])); // auth-complete ack (live order)
        break;
      }
      case 0xe5:
        seen.e5 = true;
        console.log(`[${el()}] server: RX e5 rtt-stat`);
        break;
      case 0x7e: {
        const s7e = buf.toString('latin1');
        const m = /s:([0-9A-Za-z]+)/.exec(s7e) || [];
        const ok = !!(m[1] && lastMx && C.base36Encode(C.fnv1a32(lastMx)) === m[1]);
        seen.sevenE = ok;
        console.log(`[${el()}] server: RX 7e — ${s7e.slice(0, 56)}… ${ok ? '(s==b36(fnv1a(mx)) OK)' : '(s MISMATCH)'}`);
        if (!NO7C) setTimeout(() => { try { sock.send(Buffer.from([0x7c, 0x00, 0x00, 0x00])); seen.got7c = true; console.log(`[${el()}] server: TX 7c confirm`); } catch {} }, 120 + Math.floor(Math.random() * 50));
        else console.log(`[${el()}] server: --no7c — 7c will NEVER be sent; the bot's 68 must fire on its own timer`);
        break;
      }
      case 0x68:
        seen.stat68 = true;
        console.log(`[${el()}] server: RX 68 client-stat`);
        break;
      case 0x10:
        seen.mouse++;
        break;
      default:
        break;
    }
  });
});

// ---------------- run one bot against it ----------------
server.listen(PORT, () => {
  const bot = new Bot({
    id: 0, name: 'fixtest', proxy: null,
    gameUrl: `ws://127.0.0.1:${PORT}`,
    cfg: {
      handshake: { challengeTimeoutMs: 6000 },
      mouseHz: 25,
      respawnDelayMs: [60000, 60000],
      cellRespawnDelayMs: [400, 800],
      verbose: false,
    },
    identity: { mx: 'TESTMX', os: 'win', browser: 'brave', ua: 'Chrome/145' },
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36',
    verbose: false,
    tlsProfile: null,
  });
  let finished = false;
  const finish = (code) => {
    if (finished) return;
    finished = true;
    if (worldTimer) clearInterval(worldTimer);
    try { bot.destroy(); } catch {}
    wss.clients.forEach((c) => c.terminate());
    server.close(() => process.exit(code));
    setTimeout(() => process.exit(code), 400);
  };
  bot.on('log', (m) => console.log(`        bot> ${m}`));
  bot.on('dead', (b, reason) => { console.log(`[${el()}] !!! BOT DEAD: ${reason}`); finish(1); });

  console.log(`--- lib under test: ${libDir}\n`);
  bot.joinMode = 'instant';
  bot.start();

  setTimeout(() => {
    const alive = bot.state === 'spawned';
    const chainOk = !!(seen.sevenB && seen.e2 && seen.sevenD && seen.e5 && seen.sevenE && seen.stat68 && (NO7C || seen.got7c));
    console.log('\n================ VERDICT ================');
    console.log(`7B answered + valid  : ${seen.sevenB ? 'YES' : 'NO  '}`);
    console.log(`e2 valid (current key): ${seen.e2 ? 'YES' : 'NO  '}`);
    console.log(`7d salt==t3          : ${seen.sevenD ? 'YES' : 'NO  '}`);
    console.log(`e5 sent              : ${seen.e5 ? 'YES' : 'NO  '}`);
    console.log(`7e sent + s valid    : ${seen.sevenE ? 'YES' : 'NO  '}`);
    console.log(`68 sent (7e timer)  : ${seen.stat68 ? 'YES' : 'NO  '}`);
    console.log(`7c received         : ${seen.got7c ? 'YES' : (NO7C ? '— (suppressed by --no7c)' : 'NO  ')}`);
    console.log(`world frames streamed: ${seen.worldFrames}`);
    console.log(`mouse frames from bot: ${seen.mouse}`);
    console.log(`bot still spawned    : ${alive ? 'YES' : `NO (state=${bot.state})`}`);
    const pass = alive && chainOk;
    console.log(pass ? 'PASS — instant bot answers the late 7A and survives past the watchdog' : 'FAIL — this is the 7.5s-stall signature');
    finish(pass ? 0 : 1);
  }, 9000);
});
