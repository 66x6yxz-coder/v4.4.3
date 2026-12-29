#!/usr/bin/env node
/*
 * scripts/golden-verify-wslogger.cjs — verify the full crypto chain against
 * EVERY (7A, 7B, e2, 7d, 7e) join captured by the user's
 * gota.io-WS-logger userscript (upload/*.txt). Reads the frames straight
 * from the log files — no hand-typed hex.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const C = require(path.join(__dirname, '..', 'gta-botts-3.4.5', 'lib', 'crypto'));

const FILES = process.argv.slice(2).length
  ? process.argv.slice(2)
  : ['PlayNoMouse1.txt', 'PlayNoMouse2.txt', 'PlayNoMouse3.txt', 'PlayNoMouse4.txt',
     'SpecMouse1.txt', 'SpecNoMouse2.txt', 'SpecSomeMouse3.txt',
     'Pasted Content_1797880877784.txt'].map((f) => path.join(__dirname, '..', 'upload', f));

const hexOf = (line) => { const m = line.match(/([0-9a-f]{2}(?: [0-9a-f]{2})*)\s*$/); return m ? m[1].replace(/ /g, '') : ''; };
let all = true, pairs = 0;

for (const file of FILES) {
  if (!fs.existsSync(file)) { console.log(`skip  ${path.basename(file)} (missing)`); continue; }
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  let sevenA = null, sevenB = null, e2 = null, sevenD = null, sevenE = null;
  const check = () => {
    if (!(sevenA && sevenB && e2)) return;
    pairs++;
    const f7a = Buffer.from(sevenA, 'hex');
    let ok7b = null, okE2 = null, extra = '';
    try {
      ok7b = C.solve7B(f7a).answer === Buffer.from(sevenB, 'hex').toString('ascii', 12, 12 + Buffer.from(sevenB, 'hex').readUInt16LE(10));
    } catch (e) { ok7b = false; }
    try {
      const frame = Buffer.from(e2, 'hex');
      const digest = frame.toString('ascii', 3, 35);
      okE2 = digest === C.e2Digest(f7a, 'camlan');
    } catch (e) { okE2 = false; }
    // full chain when the 7d + 7e are there too
    let dice = null;
    if (sevenD && sevenE) {
      try {
        const wire = Buffer.from(sevenD, 'hex');
        const blob = JSON.parse(C.decrypt7d(wire.subarray(3), f7a));
        const sol = C.solve7B(f7a);
        const f = C.parse7A(f7a);
        const bt = C.base36Encode(sol.answerInt >>> 0);
        const sBr = C.base36Encode(C.fnv1a32(blob.mx));
        const s7e = Buffer.from(sevenE, 'hex').toString('latin1').slice(2);
        const g = (k) => (new RegExp(`\\|${k}:([0-9A-Za-z]+)`).exec(s7e) || [])[1];
        dice = C.base36Encode(C.fnv1a32(`v5|t${bt}|f0|s${sBr}`)) === g('h')
          && C.base36Encode(C.fnv1a32(`p|${bt}|${(f.roomPad ^ f.nonce) >>> 0}`)) === g('p')
          && C.base36Encode(C.fnv1a32(`q|${bt}|${(f.t0 ^ f.t1) >>> 0}`)) === g('q')
          && C.base36Encode(C.fnv1a32(`r|${bt}|${(f.randmagic ^ f.t3) >>> 0}`)) === g('r')
          && C.base36Encode(C.fnv1a32(blob.mx)) === g('s');
        extra = ` · 7d decrypt+s ✓ · dice ${dice ? '✓' : '✗'}`;
        if (!dice) all = false;
      } catch (e) { extra = ` · 7d/dice ERROR ${e.message}`; all = false; }
    }
    const ok = ok7b && okE2;
    all = all && ok;
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${path.basename(file)}: 7B ${ok7b ? '✓' : '✗'} · e2(new key) ${okE2 ? '✓' : '✗'}${extra}`);
    sevenA = sevenB = e2 = sevenD = sevenE = null; // next join in the same file
  };
  for (const line of lines) {
    if (line.includes('▼ IN')) {
      const h = hexOf(line);
      if (h.startsWith('7a')) { check(); sevenA = h; }
      else if (h.startsWith('7c')) { check(); }
    } else if (line.includes('▲ OUT')) {
      const h = hexOf(line);
      if (h.startsWith('7b') && !sevenB) sevenB = h;
      else if (h.startsWith('e2') && !e2) e2 = h;
      else if (h.startsWith('7d') && !sevenD) sevenD = h;
      else if (h.startsWith('7e') && !sevenE) sevenE = h;
    }
  }
  check();
}
console.log(`\n${pairs} join${pairs === 1 ? '' : 's'} checked — ${all ? 'ALL VERIFIED: 7B solver + e2 key (30bc43fb…) + 7d + challenge dice are bit-exact on every captured server.' : 'AT LEAST ONE MISMATCH'}`);
process.exit(all ? 0 : 1);
