'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const net = require('node:net');
const path = require('node:path');
const { once } = require('node:events');
const { randomBytes, createHash } = require('node:crypto');
const { WebSocket } = require('ws');
const { createClient } = require('redis');

const root = path.resolve(__dirname, '..');
const token = () => randomBytes(16).toString('hex');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function freePort() {
  const server = net.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

test('Vercel entry point exports an HTTP server without opening a port', async () => {
  const { default: server } = await import('../api/ws.mjs');
  assert.equal(server.listening, false);
  assert.equal(typeof server.listen, 'function');
  assert.equal(server.listenerCount('upgrade'), 1);
});

async function startApp(t, environment = {}) {
  const port = await freePort();
  const child = spawn(process.execPath, ['server.js'], {
    cwd: root, windowsHide: true,
    env: {
      ...process.env,
      REDIS_URL: '', REDIS_NAMESPACE: '', VERCEL: '', TRUST_PROXY: '', RENDER: '',
      TLS_CERT: '', TLS_KEY: '',
      ...environment, PORT: String(port),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  t.after(() => { child.kill(); });
  for (let i = 0; i < 150; i++) {
    if (output.includes('AstraDrop listening')) return { port, child, url: `http://127.0.0.1:${port}` };
    if (child.exitCode !== null) throw new Error(output);
    await delay(50);
  }
  throw new Error(`Server did not start: ${output}`);
}

function client(t, app, { session = token(), ip = '203.0.113.10', version = '5', origin = app.url, endpoint = '/ws', extraHeaders = {} } = {}) {
  const socket = new WebSocket(`${app.url.replace('http:', 'ws:')}${endpoint}?session=${session}&v=${version}`, {
    origin, headers: { 'x-vercel-forwarded-for': ip, ...extraHeaders },
  });
  const messages = [];
  const waiters = new Set();
  socket.on('message', raw => {
    const message = JSON.parse(raw);
    messages.push(message);
    for (const waiter of [...waiters]) waiter();
  });
  socket.on('error', () => {});
  t.after(() => socket.terminate());
  const next = (type, predicate = () => true, timeout = 5000) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => { waiters.delete(check); reject(new Error(`No ${type}: ${JSON.stringify(messages).slice(0, 400)}`)); }, timeout);
    function check() {
      const index = messages.findIndex(message => message.type === type && predicate(message));
      if (index < 0) return;
      clearTimeout(timer);
      waiters.delete(check);
      resolve(messages.splice(index, 1)[0]);
    }
    waiters.add(check);
    check();
  });
  return { socket, next, session, messages, send: message => socket.send(JSON.stringify(message)) };
}

test('standalone app still serves assets, discovers peers, and relays text', { timeout: 15000 }, async t => {
  const app = await startApp(t);
  const response = await fetch(app.url);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
  assert.equal((await fetch(app.url, { method: 'POST' })).status, 404);
  assert.equal((await fetch(`${app.url}/healthz`)).status, 200);
  const healthHead = await fetch(`${app.url}/healthz`, { method: 'HEAD' });
  assert.equal(healthHead.status, 200);
  assert.equal(await healthHead.text(), '');
  assert.equal((await fetch(`${app.url}/missing-asset`)).status, 404);
  const a = client(t, app);
  const aw = await a.next('welcome');
  const b = client(t, app);
  const bw = await b.next('welcome');
  assert.equal(bw.peers[0].id, aw.self.id);
  a.send({ type: 'signal', to: bw.self.id, signal: { kind: 'text', id: 'text-test', text: 'ciao' } });
  const message = await b.next('signal');
  assert.equal(message.from, aw.self.id);
  assert.equal(message.signal.text, 'ciao');
});

test('Vercel fails closed without Redis and rejects cross-origin upgrades', { timeout: 15000 }, async t => {
  const app = await startApp(t, { VERCEL: '1' });
  const unhealthy = await fetch(`${app.url}/healthz`);
  assert.equal(unhealthy.status, 503);
  assert.deepEqual(await unhealthy.json(), { status: 'backend-unavailable' });
  const head = await fetch(`${app.url}/healthz`, { method: 'HEAD' });
  assert.equal(head.status, 503);
  assert.equal(await head.text(), '');
  assert.equal((await fetch(`${app.url}/api/ws`)).status, 503);
  for (const [origin, expected] of [[app.url, 503], ['https://evil.example', 403]]) {
    const peer = client(t, app, { origin });
    const [, response] = await once(peer.socket, 'unexpected-response');
    assert.equal(response.statusCode, expected);
    peer.socket.terminate();
  }
});

test('distributed backend across separate Node processes', {
  skip: !process.env.REDIS_TEST_URL && !process.env.REDIS_TEST_SERVER,
  timeout: 90000,
}, async t => {
  let redisUrl = process.env.REDIS_TEST_URL;
  let redisProcess;
  if (!redisUrl) {
    const port = await freePort();
    redisUrl = `redis://127.0.0.1:${port}`;
    redisProcess = spawn(process.env.REDIS_TEST_SERVER, [
      '--bind', '127.0.0.1', '--port', String(port), '--save', '', '--appendonly', 'no', '--loglevel', 'warning',
    ], { windowsHide: true, cwd: process.env.TEMP || root, stdio: 'ignore' });
    t.after(() => redisProcess.kill());
  }
  const admin = createClient({ url: redisUrl, RESP: 2, socket: { reconnectStrategy: false, connectTimeout: 1000 } });
  admin.on('error', () => {});
  for (let i = 0; ; i++) {
    try { await admin.connect(); break; } catch (error) { if (i > 40) throw error; await delay(100); }
  }
  t.after(() => { if (admin.isOpen) admin.destroy(); });
  const namespace = `test:${token()}`;
  const environment = { VERCEL: '1', REDIS_URL: redisUrl, REDIS_NAMESPACE: namespace };
  const [one, two] = await Promise.all([startApp(t, environment), startApp(t, environment)]);
  assert.equal((await fetch(`${one.url}/healthz`)).status, 200);

  const a = client(t, one);
  const aw = await a.next('welcome');
  assert.deepEqual(aw.peers, []);
  const b = client(t, two, { endpoint: '/api/ws' });
  const bw = await b.next('welcome');
  assert.equal(bw.peers[0].id, aw.self.id);
  assert.equal((await a.next('peer-joined')).peer.id, bw.self.id);

  const isolated = client(t, two, { ip: '203.0.113.99' });
  const isolatedWelcome = await isolated.next('welcome');
  assert.deepEqual(isolatedWelcome.peers, []);
  // Untrusted client-supplied forwarding headers cannot select another room.
  const spoofed = client(t, two, { ip: '203.0.113.98', extraHeaders: { 'x-forwarded-for': '203.0.113.10' } });
  assert.deepEqual((await spoofed.next('welcome')).peers, []);
  const invalidIp = client(t, two, { ip: 'not-an-ip' });
  assert.equal((await once(invalidIp.socket, 'close'))[0], 1008);

  const v6a = client(t, one, { ip: '2001:db8::1' });
  const v6aw = await v6a.next('welcome');
  const v6b = client(t, two, { ip: '2001:0db8:0:0:0:0:0:1' });
  assert.equal((await v6b.next('welcome')).peers[0].id, v6aw.self.id);

  a.send({ type: 'signal', to: bw.self.id, signal: { kind: 'text', id: 'text', text: 'Ciao da un altro processo 👋' } });
  assert.equal((await b.next('signal')).signal.text, 'Ciao da un altro processo 👋');
  a.send({ type: 'signal', to: isolatedWelcome.self.id, signal: { kind: 'text', id: 'leak', text: 'must not arrive' } });
  a.send({ type: 'relay', to: bw.self.id, id: 'bad', seq: -1, data: 'AA==' });

  // Stop-and-wait relay with real binary bytes and acknowledgements both ways.
  const source = randomBytes(128 * 1024 + 11);
  const chunks = [];
  for (let offset = 0, seq = 0; offset < source.length; offset += 16380, seq++) {
    a.send({ type: 'relay', to: bw.self.id, id: 'bytes', seq, data: source.subarray(offset, offset + 16380).toString('base64') });
    const received = await b.next('relay');
    assert.equal(received.from, aw.self.id);
    assert.equal(received.seq, seq);
    chunks.push(Buffer.from(received.data, 'base64'));
    b.send({ type: 'signal', to: aw.self.id, signal: { kind: 'ack', id: 'bytes', seq } });
    assert.equal((await a.next('signal')).signal.seq, seq);
  }
  assert.deepEqual(Buffer.concat(chunks), source);
  assert.equal(isolated.messages.some(message => message.type === 'signal'), false);
  assert.equal(b.messages.some(message => message.type === 'relay' && message.id === 'bad'), false);

  // A session moving to another instance keeps its identity and fences its old socket.
  const oldClosed = once(a.socket, 'close');
  const resumed = client(t, two, { session: a.session });
  const rw = await resumed.next('welcome');
  assert.equal(rw.self.id, aw.self.id);
  assert.equal(rw.self.name, aw.self.name);
  assert.equal((await oldClosed)[0], 4001);
  resumed.send({ type: 'signal', to: bw.self.id, signal: { kind: 'text', id: 'resume', text: 'resumed' } });
  assert.equal((await b.next('signal')).signal.text, 'resumed');

  const old = client(t, one, { version: 'old' });
  const ow = await old.next('welcome');
  resumed.send({ type: 'signal', to: ow.self.id, signal: { kind: 'offer', id: 'old-version' } });
  const rejection = await resumed.next('signal');
  assert.equal(rejection.signal.kind, 'reject');

  // Simulate stale leases and a hard-killed instance without waiting 135 seconds.
  const prefix = `astradrop:${createHash('sha256').update(namespace).digest('hex')}`;
  const room = createHash('sha256').update('203.0.113.10').digest('hex');
  const key = `${prefix}:room:${room}`;
  const record = JSON.parse(await admin.hGet(key, ow.self.id));
  record.onlineUntil = Date.now() - 1;
  await admin.hSet(key, ow.self.id, JSON.stringify(record));
  // Any membership/routing operation runs the shared lease sweep.
  resumed.send({ type: 'signal', to: bw.self.id, signal: { kind: 'text', id: 'sweep', text: 'sweep' } });
  await b.next('signal');
  assert.equal((await b.next('peer-offline', message => message.id === ow.self.id)).id, ow.self.id);
  record.expiresAt = Date.now() - 1;
  await admin.hSet(key, ow.self.id, JSON.stringify(record));
  resumed.send({ type: 'signal', to: bw.self.id, signal: { kind: 'text', id: 'sweep2', text: 'sweep2' } });
  await b.next('signal');
  await b.next('peer-left', message => message.id === ow.self.id);

  // Disconnect and resume after the original process is gone entirely.
  const remote = client(t, one);
  const remoteWelcome = await remote.next('welcome');
  const killed = once(one.child, 'exit');
  one.child.kill();
  await killed;
  const migrated = client(t, two, { session: remote.session });
  const migratedWelcome = await migrated.next('welcome');
  assert.equal(migratedWelcome.self.id, remoteWelcome.self.id);
  assert.equal(migratedWelcome.self.name, remoteWelcome.self.name);
  migrated.send({ type: 'signal', to: bw.self.id, signal: { kind: 'text', id: 'migrated', text: 'after crash' } });
  assert.equal((await b.next('signal')).signal.text, 'after crash');

  // Room capacity is enforced atomically even when joins race.
  const crowded = [];
  for (let i = 0; i < 65; i++) {
    const peer = client(t, two, { ip: '203.0.113.77' });
    crowded.push(peer);
  }
  const results = await Promise.all(crowded.map(peer => new Promise(resolve => {
    peer.socket.on('message', raw => { if (JSON.parse(raw).type === 'welcome') resolve('welcome'); });
    peer.socket.on('close', code => resolve(code));
  })));
  assert.equal(results.filter(result => result === 'welcome').length, 64);
  assert.equal(results.filter(result => result === 1013).length, 1);

  if (redisProcess) {
    const closed = once(b.socket, 'close');
    redisProcess.kill();
    assert.equal((await closed)[0], 1013);
    assert.equal((await fetch(`${two.url}/healthz`)).status, 503);
  }
});


test('standalone reconnect preserves peer identity and responds to pings', { timeout: 15000 }, async t => {
  const app = await startApp(t);
  const original = client(t, app);
  const first = await original.next('welcome');
  original.send({ type: 'ping' });
  assert.equal((await original.next('pong')).type, 'pong');
  const closed = once(original.socket, 'close');
  const resumed = client(t, app, { session: original.session });
  const second = await resumed.next('welcome');
  assert.equal(second.self.id, first.self.id);
  assert.equal(second.self.name, first.self.name);
  assert.equal((await closed)[0], 4001);
  assert.deepEqual(second.peers, []);
});


test('standalone rejects WebSocket upgrades outside its routes or origin', { timeout: 15000 }, async t => {
  const app = await startApp(t);
  for (const options of [{ endpoint: '/not-ws' }, { origin: 'https://other.example' }, { origin: app.url.replace('http:', 'ftp:') }]) {
    const peer = client(t, app, options);
    const [, response] = await once(peer.socket, 'unexpected-response');
    assert.equal(response.statusCode, 403);
    response.resume();
    peer.socket.terminate();
  }
});

test('static HEAD requests and health aliases preserve response metadata', { timeout: 15000 }, async t => {
  const app = await startApp(t);
  const get = await fetch(`${app.url}/app.js`);
  assert.equal(get.status, 200);
  assert.match(get.headers.get('content-type'), /javascript/);
  await get.arrayBuffer();
  const head = await fetch(`${app.url}/app.js`, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-type'), get.headers.get('content-type'));
  assert.equal(head.headers.get('cache-control'), 'no-store');
  assert.equal(await head.text(), '');
  const alias = await fetch(`${app.url}/api/ws?probe=1`);
  assert.equal(alias.status, 200);
  assert.deepEqual(await alias.json(), { status: 'ok' });
  assert.equal((await fetch(`${app.url}/healthz`, { method: 'POST' })).status, 404);
});


test('standalone rejects offers between incompatible app versions', { timeout: 15000 }, async t => {
  const app = await startApp(t);
  const current = client(t, app);
  const cw = await current.next('welcome');
  const old = client(t, app, { version: 'old' });
  const ow = await old.next('welcome');
  current.send({ type: 'signal', to: ow.self.id, signal: { kind: 'offer', id: 'version-mismatch' } });
  const rejection = await current.next('signal', m => m.signal?.id === 'version-mismatch');
  assert.equal(rejection.from, ow.self.id);
  assert.equal(rejection.signal.kind, 'reject');
  assert.match(rejection.signal.reason, /older AstraDrop page/);
  old.send({ type: 'ping' });
  await old.next('pong');
  assert.ok(!old.messages.some(m => m.type === 'signal' && m.from === cw.self.id && m.signal?.id === 'version-mismatch'));
});


test('standalone rejects binary WebSocket messages with unsupported-data close code', { timeout: 15000 }, async t => {
  const app = await startApp(t);
  const peer = client(t, app);
  await peer.next('welcome');
  const closed = once(peer.socket, 'close');
  peer.socket.send(Buffer.from([1, 2, 3]));
  const [code] = await closed;
  assert.equal(code, 1003);
});


test('standalone ignores malformed JSON and continues serving the same peer', { timeout: 15000 }, async t => {
  const app = await startApp(t);
  const peer = client(t, app);
  await peer.next('welcome');
  peer.socket.send('{not-json');
  peer.send(null);
  peer.send({ type: 'ping' });
  assert.equal((await peer.next('pong')).type, 'pong');
  assert.equal(peer.socket.readyState, WebSocket.OPEN);
});

test('standalone trusted proxy groups equivalent IPv6 addresses without merging distinct IPs', { timeout: 15000 }, async t => {
  const app = await startApp(t, { TRUST_PROXY: '1' });
  const a = client(t, app, { extraHeaders: { 'x-forwarded-for': '2001:db8::1' } });
  const aw = await a.next('welcome');
  const b = client(t, app, { extraHeaders: { 'x-forwarded-for': '2001:0db8:0:0:0:0:0:1' } });
  assert.equal((await b.next('welcome')).peers[0].id, aw.self.id);
  const c = client(t, app, { extraHeaders: { 'x-forwarded-for': '2001:db8::2' } });
  assert.deepEqual((await c.next('welcome')).peers, []);
});

test('invalid scoped forwarding addresses are rejected without stopping the server', { timeout: 15000 }, async t => {
  const app = await startApp(t, { TRUST_PROXY: '1' });
  const invalid = client(t, app, { extraHeaders: { 'x-forwarded-for': 'fe80::1%eth0' } });
  assert.equal((await once(invalid.socket, 'close'))[0], 1008);
  const healthy = client(t, app, { extraHeaders: { 'x-forwarded-for': '2001:db8::1' } });
  assert.equal((await healthy.next('welcome')).type, 'welcome');
  assert.equal((await fetch(app.url + '/healthz')).status, 200);
});

test('repeated Redis subscription cleanup preserves replacement listeners', async () => {
  const { RedisRooms } = require('../lib/redis-rooms');
  const broker = new RedisRooms('redis://127.0.0.1:6379', 'cleanup-test');
  broker.connect = async () => {};
  const old = await broker.subscribe('room', () => {});
  old();
  const replacement = () => {};
  const stop = await broker.subscribe('room', replacement);
  old();
  assert.ok(broker.listeners.get('room').has(replacement));
  stop();
  assert.equal(broker.listeners.has('room'), false);
});
