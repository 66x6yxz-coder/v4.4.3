#!/usr/bin/env node
/*
 * scripts/golden-verify-current-build.cjs — verify the whole crypto chain
 * against the browser capture of 2026-12-21 19:21:08 (current build, wasm
 * 000db29a), captured by the user's gota.io-WS-logger userscript.
 *
 * Golden frames (from upload/Pasted Content_1797880877784.txt):
 *   7A  42B  7a 05 61 78 00 00 da 2e df 9d 78 07 d6 99 07 04 01 00 06 03 05
 *           02 a1 0d 8a 6e 21 b9 05 55 fa 71 b6 8d a2 0c cd bc 39 5b c1 11
 *   7B      answer "11JW8MM"
 *   e2      digest "0af16f12f6ab127ce0696f74abab4a31"  (e2 01 00 <32 ascii> 00)
 *   7e      "5v:5|h:EDPGHQ|f:0|s:5ZRF07|p:IVBFYX|q:VU5DTQ|r:1G6IS89"
 *   7d      577B captured blob (decrypted here to recover mx for the dice checks)
 */
'use strict';
const fs = require('fs');
const path = require('path');
// v3.4.6: used to hardcode ../gta-botts-3.4.4/lib/crypto.js (a sandbox path —
// broke the shipped zip in 3.4.5 with MODULE_NOT_FOUND). Resolve the crypto
// lib that ships NEXT TO this tool, like every other tools/ script.
const C = require(path.join(__dirname, '..', 'lib', 'crypto.js'));

const H7A = '7a0561780000da2edf9d7807d6990704010006030502a10d8a6e21b90555fa71b68da20ccdbc395bc111';
const want7b = '11JW8MM';
const wantE2 = '0af16f12f6ab127ce0696f74abab4a31';
const want7e = { h: 'EDPGHQ', p: 'IVBFYX', q: 'VU5DTQ', r: '1G6IS89' };

const f7a = Buffer.from(H7A, 'hex');
const ok = (name, got, want) => {
  const pass = got === want;
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${pass ? '' : `  (want ${want}, got ${got})`}`);
  return pass;
};

let all = true;

// 1. 7B solver — the challenge VM
const sol = C.solve7B(f7a);
all = ok('7B answer == browser answer', sol.answer, want7b) && all;

// 2. e2 version-proof — THE NEW KEY CHECK (current build, key 30bc43fb…)
const gotE2 = C.e2Digest(f7a, 'camlan');
all = ok('e2 digest == browser digest (NEW KEY 30bc43fb…)', gotE2, wantE2) && all;
const LEGACY = '278b4463bbd55b7b1a845e4b31d7924f463560fe413419a29a66ea5e8fcad32f713ce96a0529a6450878d47f577238d8f722fb0c3cb4535ac90edd558a06bf9a59b7fdbd433a46041687dfc42ee197049681e4968cc3f828bcd016c564b1165bd9796fa7cade18b6a2b0aecbb31489aae5cfbb51893fa3ac1df8ba66464274bd';
const oldE2 = C.e2Digest(f7a, 'camlan', null, 'a', LEGACY);
console.log(`      (old key would give ${oldE2} — ${oldE2 === wantE2 ? 'MATCHES?!' : 'does NOT match, as expected after the rotation'})`);

// 3. decrypt the browser's own 7d with its own 7A → mx + fields
// v3.4.6: the 577B golden 7d wire frame is EMBEDDED (the 3.4.5 zip shipped
// a broken tool — it required ../gta-botts-3.4.4/lib/crypto.js and read the
// capture from ../upload/…, neither of which exists in the shipped folder).
// If the original capture file is present (sandbox layout), we still prefer
// re-extracting from it, so the constant can never silently drift.
let wire7d = null;
const capPath = path.join(__dirname, '..', 'upload', 'Pasted Content_1797880877784.txt');
if (fs.existsSync(capPath)) {
  const m = /OUT 577B\s+(7d[0-9a-f][0-9a-f ]+)/.exec(fs.readFileSync(capPath, 'utf8'));
  if (m) wire7d = Buffer.from(m[1].replace(/\s+/g, ''), 'hex');
}
const GOLDEN_7D = '7d3e02e1415a0692a87be89fcc79af3541a5265f0a6addc722c1aba86eb96c6efbfd16e8165fcfa2c70a23787321727f666239b049cfb298c09b401947966a3c63c2e6d133bca3ff9ce92f73ed5db5331c940a39112180ea0e1e8b05433a8f3565c3e53c74b07e964b2ae4d8574068c4b6c1cb0d43d0ba20a43b9476c8d70c7a7b1562f2969f35e4ea2295de241ad639a8dc3d9d41253de92d91e004842a8553851f7fdfe39fd3bbbd6628e583339d6a2e4b342147040387ba7992a411aa4383df9dcb19f61a702b65af0398baf69a013963fcd96fdd67051638acd403fec19211001d5cd67b1a2e61589c873dafa042adc9cc712fa33eac57b946297c77097a6c34c91cfb52ab3a3060fd913f15d29413babc753e6dcc3caed2ab631d4f30c3ff0e663d1800b22d9a511a1243c7befa99cf6ccc8406b7c5909c6637bae2d106f892a2967ff63f354f57cfa60f49f942697ea879dcd4b61398d6049132f85d64e31afb3c1c95adfbed61fde1876df5d16268e927d24c7f284535258112e35ca072a572b90e0bfe33271a130605972643b2ba9f4e6299f369cb3b4e40831864e47fae341b9a70e514baa84bd4088be239d825c1c880d1ac6b7efe955284a6f26ee9c0be97df8ad795f3205b70c159705999b87b2ef0c8273aabf9a10ef2510fdab2d257306fcc95968bc490f8382b9743d20759fdc54819c283bc78b30506fea37a533f2ff36b2aaffac918bdf30e38da8cbe51c47d744b885807b02057e85cce7913564eaa44229bd7c172b87a2295b796944c0e9d2a76cb92af17aaaf349e67c3';
if (!wire7d) wire7d = Buffer.from(GOLDEN_7D, 'hex');
if (wire7d.length !== 577) { console.log(`FAIL  golden 7d should be 577B, got ${wire7d.length}B`); process.exit(1); }
const plain = C.decrypt7d(wire7d.subarray(3), f7a);
const blob = JSON.parse(plain);
console.log(`INFO  browser 7d decrypted: mx=${blob.mx} salt=${blob.salt} tv=${blob.tv} (${plain.length}B plain, ${wire7d.length}B wire)`);
const f = C.parse7A(f7a);
all = ok('browser 7d salt == t3 of its own 7A (session bind)', String(blob.salt), String(f.t3 | 0)) && all;

// 4. 7e s == base36(fnv1a32(mx))
const wantS = '5ZRF07';
all = ok('7e s == b36(fnv1a32(mx))', C.base36Encode(C.fnv1a32(blob.mx)), wantS) && all;

// 5. challenge dice h/p/q/r reproduce from the 7A + answer + mx
const bt = C.base36Encode(sol.answerInt >>> 0);
const sBr = C.base36Encode(C.fnv1a32(blob.mx));
const dice = {
  h: C.base36Encode(C.fnv1a32(`v5|t${bt}|f0|s${sBr}`)),
  p: C.base36Encode(C.fnv1a32(`p|${bt}|${(f.roomPad ^ f.nonce) >>> 0}`)),
  q: C.base36Encode(C.fnv1a32(`q|${bt}|${(f.t0 ^ f.t1) >>> 0}`)),
  r: C.base36Encode(C.fnv1a32(`r|${bt}|${(f.randmagic ^ f.t3) >>> 0}`)),
};
all = ok('7e h (challenge dice)', dice.h, want7e.h) && all;
all = ok('7e p (challenge dice)', dice.p, want7e.p) && all;
all = ok('7e q (challenge dice)', dice.q, want7e.q) && all;
all = ok('7e r (challenge dice)', dice.r, want7e.r) && all;
all = ok('7e cr == b36(t4 & 0xff)', C.base36Encode(f.t4 & 0xff), String(blob.checksumRef)) && all;

// 6. frame shapes the bot must produce
const b7b = C.build7BFrame(f7a);
all = ok('build7BFrame(7A) wire == browser 7B wire', b7b.toString('hex'), '7b0561780000da2edf9d070031314a57384d4d') && all;
const e2f = C.buildE2Frame(gotE2, 'capture');
all = ok('e2 frame shape [e2][01][00][32 ascii][00]', e2f.length === 36 && e2f[35] === 0, true) && all;

console.log(all ? '\nALL CHECKS PASSED — the new e2 key + the whole crypto chain are bit-exact for the CURRENT build.' : '\nSOME CHECKS FAILED.');
process.exit(all ? 0 : 1);
