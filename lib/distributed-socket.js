'use strict';

const { createHash, randomUUID, randomInt } = require('node:crypto');
const { WebSocket } = require('ws');

const adjectives = ['Brave', 'Calm', 'Bright', 'Swift', 'Gentle', 'Happy', 'Quiet', 'Clever'];
const animals = ['Fox', 'Otter', 'Owl', 'Panda', 'Lynx', 'Dolphin', 'Falcon', 'Koala'];

function attachDistributedSocket(socket, req, { broker, room, version, joinUrls }) {
  const id = createHash('sha256').update(`${room}\0${req.resumeToken}`).digest('hex');
  const connection = randomUUID();
  let ready = false;
  let joined = false;
  let unsubscribe;
  let timer;
  let pending = 0;
  let queue = Promise.resolve();
  const bufferedEvents = [];
  const send = message => {
    if (socket.readyState !== WebSocket.OPEN) return;
    if (socket.bufferedAmount > 1024 * 1024) {
      socket.close(1013, 'Receiver is busy; reconnect to resume');
      return;
    }
    socket.send(JSON.stringify(message));
  };
  const fail = () => {
    clearInterval(timer);
    socket.close(1013, 'Shared backend unavailable; reconnecting');
  };
  const deliver = event => {
    if (event.type === 'unavailable') return fail();
    if (event.type === 'replace') {
      if (event.id === id && event.connection === connection) socket.close(4001, 'Session reconnected');
      return;
    }
    if (event.type === 'deliver') {
      if (event.id === id && event.connection === connection) send(event.message);
    } else if ((event.peer?.id || event.id) !== id) send(event);
  };

  socket.alive = true;
  socket.on('pong', () => { socket.alive = true; });
  socket.on('error', () => {});
  socket.on('close', () => {
    clearInterval(timer);
    unsubscribe?.();
    if (joined) broker.run(room, 'leave', id, connection).catch(() => {});
  });

  let windowStart = Date.now();
  let messages = 0;
  let controls = 0;
  socket.on('message', (data, binary) => {
    if (!ready || binary) return void socket.close(1003, 'Wait for welcome; JSON messages required');
    if (Date.now() - windowStart >= 1000) { windowStart = Date.now(); messages = 0; controls = 0; }
    if (++messages > 4096) return void socket.close(1008, 'Too many messages');
    let message;
    try { message = JSON.parse(data.toString()); } catch { return; }
    if (message?.type === 'ping') return send({ type: 'pong' });
    if (!message || typeof message.to !== 'string' || message.to.length > 80) return;
    let outgoing;
    if (message.type === 'relay') {
      if (typeof message.id !== 'string' || message.id.length > 80
        || !Number.isSafeInteger(message.seq) || message.seq < 0
        || typeof message.data !== 'string' || message.data.length > 21848
        || !/^[A-Za-z0-9+/]*={0,2}$/.test(message.data)) return;
      outgoing = { type: 'relay', id: message.id, seq: message.seq, data: message.data };
    } else if (message.type === 'signal') {
      const signal = message.signal;
      if (!signal || typeof signal !== 'object' || Array.isArray(signal)) return;
      const ack = signal.kind === 'ack' && Number.isSafeInteger(signal.seq) && signal.seq >= 0;
      if (!ack && ++controls > 256) return void socket.close(1008, 'Too many control messages');
      outgoing = { type: 'signal', signal };
    } else return;
    // Bound work waiting for Redis, including relay chunks, on slow connections.
    if (++pending > 32) return void socket.close(1013, 'Sender is too fast; reconnect to resume');
    queue = queue.then(async () => {
      if (socket.readyState !== WebSocket.OPEN) return;
      await broker.run(room, 'route', id, connection, message.to, JSON.stringify(outgoing), version);
    }).catch(fail).finally(() => { pending--; });
  });

  (async () => {
    try {
      unsubscribe = await broker.subscribe(room, event => {
        if (ready) deliver(event);
        else if (bufferedEvents.length < 128) bufferedEvents.push(event);
        else fail();
      });
      if (socket.readyState !== WebSocket.OPEN) { unsubscribe(); return; }
      const name = `${adjectives[randomInt(adjectives.length)]} ${animals[randomInt(animals.length)]}`;
      const result = await broker.run(room, 'join', id, connection, name, req.appVersion);
      if (result.full) { socket.close(1013, 'Network room is full'); return; }
      joined = true;
      if (socket.readyState !== WebSocket.OPEN) {
        unsubscribe();
        await broker.run(room, 'leave', id, connection);
        return;
      }
      // Redis encodes an empty Lua table as {}, so normalize the peer list.
      send({ type: 'welcome', version, self: result.self,
        peers: Array.isArray(result.peers) ? result.peers : [], joinUrls });
      ready = true;
      for (const event of bufferedEvents) deliver(event);
      bufferedEvents.length = 0;
      let touching = false;
      timer = setInterval(async () => {
        if (touching || socket.readyState !== WebSocket.OPEN) return;
        touching = true;
        try {
          if (!await broker.run(room, 'touch', id, connection)) socket.close(4001, 'Session lease expired');
        } catch { fail(); }
        finally { touching = false; }
      }, 15000);
      timer.unref();
    } catch { unsubscribe?.(); fail(); }
  })();
}

module.exports = { attachDistributedSocket };
