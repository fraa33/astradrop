'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID, randomInt } = require('node:crypto');
const { WebSocketServer, WebSocket } = require('ws');

const port = Number(process.env.PORT || 3000);
const trustProxy = process.env.TRUST_PROXY === '1';
const rooms = new Map();
const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/index.html', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
]);

const server = http.createServer((req, res) => {
  const asset = assets.get(req.url.split('?')[0]);
  if (!asset || !['GET', 'HEAD'].includes(req.method)) {
    res.writeHead(404).end('Not found');
    return;
  }
  fs.readFile(path.join(__dirname, 'public', asset[0]), (error, data) => {
    if (error) return void res.writeHead(500).end('Unable to load asset');
    res.writeHead(200, {
      'Content-Type': asset[1],
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'self'; connect-src 'self' ws: wss:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
    });
    res.end(req.method === 'HEAD' ? undefined : data);
  });
});

const wss = new WebSocketServer({ noServer: true, maxPayload: 128 * 1024, perMessageDeflate: false });
const adjectives = ['Brave', 'Calm', 'Bright', 'Swift', 'Gentle', 'Happy', 'Quiet', 'Clever'];
const animals = ['Fox', 'Otter', 'Owl', 'Panda', 'Lynx', 'Dolphin', 'Falcon', 'Koala'];
const send = (socket, message) => {
  if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
};
const describe = socket => ({ id: socket.id, name: socket.name });

server.on('upgrade', (req, socket, head) => {
  // Origin checking prevents another website from joining a visitor's room.
  let validOrigin = false;
  try { validOrigin = new URL(req.headers.origin).host === req.headers.host; } catch {}
  if (req.url !== '/ws' || !validOrigin) {
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    return;
  }
  wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req));
});

wss.on('connection', (socket, req) => {
  // Enable only behind a reverse proxy that overwrites X-Forwarded-For.
  const forwarded = trustProxy && req.headers['x-forwarded-for'];
  const address = (forwarded ? forwarded.split(',')[0].trim() : req.socket.remoteAddress) || 'unknown';
  const roomKey = address.replace(/^::ffff:/, '');
  let room = rooms.get(roomKey);
  if (!room) rooms.set(roomKey, room = new Map());
  if (room.size >= 64) return void socket.close(1013, 'Network room is full');
  socket.id = randomUUID();
  const baseName = `${adjectives[randomInt(adjectives.length)]} ${animals[randomInt(animals.length)]}`;
  socket.name = baseName;
  let suffix = 2;
  while ([...room.values()].some(peer => peer.name === socket.name)) socket.name = `${baseName} ${suffix++}`;
  socket.alive = true;
  socket.on('pong', () => { socket.alive = true; });
  socket.on('error', () => {});
  send(socket, { type: 'welcome', self: describe(socket), peers: [...room.values()].map(describe) });
  for (const peer of room.values()) send(peer, { type: 'peer-joined', peer: describe(socket) });
  room.set(socket.id, socket);

  let windowStart = Date.now();
  let messageCount = 0;
  socket.on('message', (data, binary) => {
    if (Date.now() - windowStart >= 1000) { windowStart = Date.now(); messageCount = 0; }
    if (++messageCount > 100) return void socket.close(1008, 'Too many messages');
    if (binary) return void socket.close(1003, 'JSON messages required');
    let message;
    try { message = JSON.parse(data.toString()); } catch { return; }
    if (!message || message.type !== 'signal' || typeof message.to !== 'string') return;
    const signal = message.signal;
    if (!signal || typeof signal !== 'object' || Array.isArray(signal)) return;
    const target = room.get(message.to);
    if (target && target !== socket) send(target, { type: 'signal', from: socket.id, signal });
  });
  socket.on('close', () => {
    room.delete(socket.id);
    for (const peer of room.values()) send(peer, { type: 'peer-left', id: socket.id });
    if (!room.size) rooms.delete(roomKey);
  });
});

const heartbeat = setInterval(() => {
  for (const socket of wss.clients) {
    if (!socket.alive) { socket.terminate(); continue; }
    socket.alive = false;
    socket.ping();
  }
}, 30000);
heartbeat.unref();
server.listen(port, '0.0.0.0', () => console.log(`AstraDrop listening on http://localhost:${port}`));
