#!/usr/bin/env node
/*
 * panel-lab hub stub — a fake gota-bots hub on 127.0.0.1:5000 so the real
 * userscript thinks the farm is online and shows its control panel.
 *
 *   GET  /status        -> the shape the panel expects
 *   POST /msg           -> records the action (this is how the lab PROVES a
 *                          button click reached the controller)
 *   WS   /              -> same, for the ws transport
 *   GET  /log?clear=1   -> everything recorded since the last clear
 *
 * Usage: node tools/panel-lab/hub-stub.js [port]
 */
'use strict';
const http = require('http');
const path = require('path');
const { WebSocketServer } = require(path.join(__dirname, '..', '..', 'node_modules', 'ws'));

const PORT = parseInt(process.argv[2] || '5000', 10);
const log = [];

const STATUS = {
  t: 'status',
  alive: 3,
  total: 18,
  observing: 2,
  maxLive: 18,
  exits: { warm: 2, cold: 1, degraded: 0, burned: 1 },
};

function record(kind, obj) {
  log.push({ at: Date.now(), via: kind, msg: obj });
  if (log.length > 500) log.splice(0, log.length - 500);
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (req.method === 'GET' && url.pathname === '/status') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify(STATUS));
    return;
  }
  if (req.method === 'GET' && url.pathname === '/log') {
    const out = log.slice();
    if (url.searchParams.get('clear') === '1') log.length = 0;
    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify(out));
    return;
  }
  if (req.method === 'POST' && url.pathname === '/msg') {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      let msg = null;
      try { msg = JSON.parse(body); } catch (e) { msg = { raw: body }; }
      record('http', msg);
      res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
      res.end('{"ok":1}');
    });
    return;
  }
  res.writeHead(404, { 'Access-Control-Allow-Origin': '*' });
  res.end('{}');
});

const wss = new WebSocketServer({ server, path: '/' });
wss.on('connection', (ws) => {
  ws.send(JSON.stringify(STATUS));
  ws.on('message', (data) => {
    let msg = null;
    try { msg = JSON.parse(String(data)); } catch (e) { msg = { raw: String(data) }; }
    record('ws', msg);
    if (msg && msg.t === 'status') ws.send(JSON.stringify(STATUS));
  });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[hub-stub] listening on 127.0.0.1:${PORT} (ws + http)`);
});
