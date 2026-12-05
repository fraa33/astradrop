'use strict';

const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID, randomInt, createHash } = require('node:crypto');
const { WebSocketServer, WebSocket } = require('ws');
const { RedisRooms } = require('./lib/redis-rooms');
const { attachDistributedSocket } = require('./lib/distributed-socket');

const port = Number(process.env.PORT || 3000);
const APP_VERSION = '5';
const trustProxy = process.env.TRUST_PROXY === '1';
const renderProxy = process.env.TRUST_PROXY === 'render' && process.env.RENDER === 'true';
const vercel = process.env.VERCEL === '1';
const namespace = process.env.REDIS_NAMESPACE || [
  process.env.VERCEL_PROJECT_PRODUCTION_URL || 'astradrop',
  process.env.VERCEL_ENV || 'local',
  process.env.VERCEL_ENV === 'preview' ? process.env.VERCEL_GIT_COMMIT_REF || 'preview' : '',
].join(':');
const broker = process.env.REDIS_URL ? new RedisRooms(process.env.REDIS_URL, namespace) : null;
const rooms = new Map();
const tls = process.env.TLS_CERT && process.env.TLS_KEY ? {
  cert: fs.readFileSync(process.env.TLS_CERT), key: fs.readFileSync(process.env.TLS_KEY),
} : null;
const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/index.html', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
  ['/sw.js', ['sw.js', 'text/javascript; charset=utf-8']],
  ['/manifest.json', ['manifest.json', 'application/manifest+json']],
  ['/icon-192.png', ['icon-192.png', 'image/png']],
  ['/icon-512.png', ['icon-512.png', 'image/png']],
  ['/favicon.svg', ['favicon.svg', 'image/svg+xml']],
]);

const server = (tls ? https.createServer.bind(https, tls) : http.createServer)(async (req, res) => {
  if (['/healthz', '/api/ws'].includes(req.url.split('?')[0]) && ['GET', 'HEAD'].includes(req.method)) {
    let healthy = !vercel || Boolean(broker);
    try { if (broker) healthy = await broker.health(); } catch { healthy = false; }
    res.writeHead(healthy ? 200 : 503, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(req.method === 'HEAD' ? undefined : JSON.stringify({ status: healthy ? 'ok' : 'backend-unavailable' }));
    return;
  }
  const asset = assets.get(req.url.split('?')[0]);
  if (!asset || !['GET', 'HEAD'].includes(req.method)) {
    res.writeHead(404).end('Not found');
    return;
  }
  fs.readFile(path.join(__dirname, 'public', asset[0]), (error, data) => {
    if (error) return void res.writeHead(500).end('Unable to load asset');
    res.writeHead(200, {
      'Content-Type': asset[1],
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'self'; img-src 'self' data: blob:; connect-src 'self' ws: wss:; worker-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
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
const describe = socket => ({ id: socket.id, name: socket.name, online: socket.readyState === WebSocket.OPEN, version: socket.appVersion });
function isLocal(address) {
  return /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(address)
    || address === '::1' || /^(fc|fd|fe[89ab])/i.test(address);
}

server.on('upgrade', (req, socket, head) => {
  // Origin checking prevents another website from joining a visitor's room.
  let validOrigin = false;
  try {
    const origin = new URL(req.headers.origin);
    validOrigin = ['http:', 'https:'].includes(origin.protocol) && origin.host === req.headers.host;
  } catch {}
  let url;
  try { url = new URL(req.url, 'http://localhost'); } catch {}
  if (!['/ws', '/api/ws'].includes(url?.pathname) || !validOrigin) {
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    return;
  }
  if (vercel && !broker) {
    socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\nConfigure REDIS_URL');
    return;
  }
  const token = url.searchParams.get('session');
  req.appVersion = url.searchParams.get('v') || '';
  req.resumeToken = /^[a-f0-9]{32}$/.test(token || '') ? token : randomUUID();
  wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req));
});

wss.on('connection', (socket, req) => {
  socket.appVersion = req.appVersion;
  // Enable only behind a reverse proxy that overwrites X-Forwarded-For.
  const proxyAddress = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  const forwarded = vercel ? req.headers['x-vercel-forwarded-for']
    : renderProxy ? req.headers['x-forwarded-for']
    : trustProxy && (proxyAddress === '127.0.0.1' || proxyAddress === '::1')
      && (req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for']);
  const address = ((forwarded ? forwarded.split(',')[0].trim() : vercel ? '' : req.socket.remoteAddress) || '').replace(/^::ffff:/, '');
  if (!net.isIP(address) || (forwarded && address.includes('%'))) return void socket.close(1008, 'Invalid client address');
  // Direct LAN clients have different private IPs; localhost belongs to that LAN too.
  // A public host still groups visitors by their public IP, never by a client-supplied room.
  // Canonicalize equivalent IPv6 spellings for both standalone and distributed rooms.
  const canonical = net.isIP(address) === 6 ? new URL(`http://[${address.split('%')[0]}]/`).hostname : address;
  const roomKey = !forwarded && isLocal(canonical.replace(/^\[|\]$/g, '')) ? 'local-network' : canonical;
  if (broker) {
    // Keep raw IPs out of Redis keys.
    const room = createHash('sha256').update(roomKey).digest('hex');
    const joinUrls = roomKey === 'local-network' && !vercel ? localJoinUrls() : [];
    attachDistributedSocket(socket, req, { broker, room, version: APP_VERSION, joinUrls });
    return;
  }
  let room = rooms.get(roomKey);
  if (!room) rooms.set(roomKey, room = new Map());
  const previous = [...room.values()].find(peer => peer.resumeToken === req.resumeToken);
  if (!previous && room.size >= 64) return void socket.close(1013, 'Network room is full');
  socket.id = previous?.id || randomUUID();
  socket.resumeToken = req.resumeToken;
  const baseName = `${adjectives[randomInt(adjectives.length)]} ${animals[randomInt(animals.length)]}`;
  socket.name = previous?.name || baseName;
  let suffix = 2;
  while (!previous && [...room.values()].some(peer => peer.name === socket.name)) socket.name = `${baseName} ${suffix++}`;
  if (previous) {
    clearTimeout(previous.removeTimer);
    previous.close(4001, 'Session reconnected');
  }
  socket.alive = true;
  socket.on('pong', () => { socket.alive = true; });
  socket.on('error', () => {});
  const joinUrls = roomKey === 'local-network' ? localJoinUrls() : [];
  send(socket, { type: 'welcome', version: APP_VERSION, self: describe(socket), peers: [...room.values()].filter(peer => peer !== previous).map(describe), joinUrls });
  for (const peer of room.values()) if (peer !== previous) send(peer, { type: 'peer-joined', peer: describe(socket) });
  room.set(socket.id, socket);

  let windowStart = Date.now();
  let messageCount = 0;
  let controlCount = 0;
  socket.on('message', (data, binary) => {
    if (Date.now() - windowStart >= 1000) { windowStart = Date.now(); messageCount = 0; controlCount = 0; }
    if (++messageCount > 65536) return void socket.close(1008, 'Too many messages');
    if (binary) return void socket.close(1003, 'JSON messages required');
    let message;
    try { message = JSON.parse(data.toString()); } catch { return; }
    if (message?.type === 'ping') { send(socket, { type: 'pong' }); return; }
    if (!message || typeof message.to !== 'string') return;
    const target = room.get(message.to);
    if (!target || target === socket) return;
    if (message.type === 'relay') {
      if (typeof message.id !== 'string' || message.id.length > 80
        || !Number.isSafeInteger(message.seq) || message.seq < 0
        || typeof message.data !== 'string' || message.data.length > 21848
        || !/^[A-Za-z0-9+/]*={0,2}$/.test(message.data)) return;
      if (target.bufferedAmount > 1024 * 1024) {
        send(socket, { type: 'relay-error', id: message.id });
        return;
      }
      send(target, { type: 'relay', from: socket.id, id: message.id, seq: message.seq, data: message.data });
      return;
    }
    if (message.type !== 'signal') return;
    const signal = message.signal;
    if (!signal || typeof signal !== 'object' || Array.isArray(signal)) return;
    if (signal.kind === 'offer' && (socket.appVersion !== APP_VERSION || target.appVersion !== APP_VERSION)) {
      send(socket, { type: 'signal', from: target.id, signal: {
        kind: 'reject', id: signal.id,
        reason: 'An older AstraDrop page is open. Close AstraDrop tabs on both devices and reopen the app using the latest shared address.',
      } });
      return;
    }
    const ack = signal.kind === 'ack' && Number.isSafeInteger(signal.seq) && signal.seq >= 0;
    if (!ack && ++controlCount > 256) return void socket.close(1008, 'Too many control messages');
    send(target, { type: 'signal', from: socket.id, signal });
  });
  socket.on('close', (code, reason) => {
    if (room.get(socket.id) !== socket) return;
    console.log(`Socket ${socket.id.slice(0, 8)} disconnected (${code}${reason.length ? ': ' + reason.toString() : ''})`);
    for (const peer of room.values()) send(peer, { type: 'peer-offline', id: socket.id });
    // Safari may suspend a socket while its file picker or another app is open.
    socket.removeTimer = setTimeout(() => {
      if (room.get(socket.id) !== socket) return;
      room.delete(socket.id);
      for (const peer of room.values()) send(peer, { type: 'peer-left', id: socket.id });
      if (!room.size) rooms.delete(roomKey);
    }, 90000);
    socket.removeTimer.unref();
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
function localJoinUrls() {
  return [...new Set(Object.values(os.networkInterfaces()).flat()
    .filter(entry => entry.family === 'IPv4' && !entry.internal && isLocal(entry.address))
    .map(entry => `${tls ? 'https' : 'http'}://${entry.address}:${server.address().port}/`))];
}

// Vercel imports the HTTP server and handles listening and WebSocket upgrades.
// npm start still runs exactly the same app as a standalone local server.
if (require.main === module) {
  server.listen(port, '0.0.0.0', () => console.log(`AstraDrop listening on ${tls ? 'https' : 'http'}://localhost:${port}`));
}
server.on('close', () => { clearInterval(heartbeat); broker?.close(); });
module.exports = server;
