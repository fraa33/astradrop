'use strict';

const { createClient } = require('redis');
const { createHash } = require('node:crypto');

// All membership changes and routing decisions are atomic. Redis's clock also
// expires leases after an instance disappears without running a close handler.
const SCRIPT = `
local key, channel, room = KEYS[1], ARGV[1], ARGV[2]
local clock = redis.call('TIME')
local now = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)
local op, id, connection = ARGV[3], ARGV[4], ARGV[5]
local function emit(event)
  redis.call('PUBLISH', channel, cjson.encode({room=room, event=event}))
end
local function describe(peer)
  return {id=peer.id, name=peer.name, version=peer.version, online=peer.online}
end
local members = {}
local entries = redis.call('HGETALL', key)
for i=1,#entries,2 do
  local peer = cjson.decode(entries[i+1])
  if peer.expiresAt <= now then
    redis.call('HDEL', key, peer.id)
    emit({type='peer-left', id=peer.id})
  else
    if peer.online and peer.onlineUntil <= now then
      peer.online = false
      redis.call('HSET', key, peer.id, cjson.encode(peer))
      emit({type='peer-offline', id=peer.id})
    end
    members[peer.id] = peer
  end
end
local peer = members[id]
if op == 'join' then
  local count, names, peers = 0, {}, {}
  for otherId, other in pairs(members) do
    count = count + 1
    names[other.name] = true
    if otherId ~= id then table.insert(peers, describe(other)) end
  end
  if not peer and count >= 64 then return cjson.encode({full=true}) end
  local name = peer and peer.name or ARGV[6]
  if not peer then
    local suffix = 2
    while names[name] do name = ARGV[6] .. ' ' .. suffix; suffix = suffix + 1 end
  elseif peer.connection ~= connection then
    emit({type='replace', id=id, connection=peer.connection})
  end
  peer = {id=id, connection=connection, name=name, version=ARGV[7],
    online=true, onlineUntil=now+45000, expiresAt=now+135000}
  redis.call('HSET', key, id, cjson.encode(peer))
  redis.call('PEXPIRE', key, 180000)
  emit({type='peer-joined', peer=describe(peer)})
  return cjson.encode({self=describe(peer), peers=peers})
end
if not peer or peer.connection ~= connection then return 'false' end
if op == 'touch' then
  -- A lost lease must reconnect and announce itself again.
  if not peer.online then return 'false' end
  peer.onlineUntil = now + 45000
  peer.expiresAt = now + 135000
  redis.call('HSET', key, id, cjson.encode(peer))
  redis.call('PEXPIRE', key, 180000)
  return 'true'
elseif op == 'leave' then
  peer.online = false
  peer.onlineUntil = now
  peer.expiresAt = now + 90000
  redis.call('HSET', key, id, cjson.encode(peer))
  emit({type='peer-offline', id=id})
  return 'true'
elseif op == 'route' then
  if not peer.online then return 'false' end
  local target = members[ARGV[6]]
  if not target or not target.online or target.id == id then return 'false' end
  local message = cjson.decode(ARGV[7])
  message.from = id
  if message.type == 'signal' and message.signal.kind == 'offer'
    and (peer.version ~= ARGV[8] or target.version ~= ARGV[8]) then
    emit({type='deliver', id=id, connection=connection, message={type='signal', from=target.id,
      signal={kind='reject', id=message.signal.id,
        reason='Close old AstraDrop tabs on both devices and reopen the latest app.'}}})
  else
    emit({type='deliver', id=target.id, connection=target.connection, message=message})
  end
  return 'true'
end
return 'false'
`;

class RedisRooms {
  constructor(url, namespace) {
    this.url = url;
    // Namespaces isolate projects, production, and individual preview branches.
    this.prefix = `astradrop:${createHash('sha256').update(namespace).digest('hex')}`;
    this.listeners = new Map();
    this.clients = null;
    this.connecting = null;
  }

  async connect() {
    if (this.connecting) return this.connecting;
    const command = createClient({ url: this.url, RESP: 2, disableOfflineQueue: true,
      socket: { connectTimeout: 5000, reconnectStrategy: false } });
    const subscriber = command.duplicate();
    const clients = [command, subscriber];
    this.clients = clients;
    const fail = () => {
      if (this.clients !== clients) return;
      this.clients = null;
      this.connecting = null;
      for (const client of clients) if (client.isOpen) client.destroy();
      // Pub/sub does not replay messages. Reconnect browsers rather than silently
      // continuing after a subscription gap with missing offers or file chunks.
      for (const listeners of this.listeners.values()) {
        for (const listener of [...listeners]) listener({ type: 'unavailable' });
      }
    };
    for (const client of clients) client.on('error', fail);
    this.connecting = (async () => {
      try {
        await Promise.all(clients.map(client => client.connect()));
        await subscriber.withAbortSignal(AbortSignal.timeout(5000)).subscribe(`${this.prefix}:events`, raw => {
          let envelope;
          try { envelope = JSON.parse(raw); } catch { return; }
          for (const listener of this.listeners.get(envelope.room) || []) listener(envelope.event);
        });
        return command;
      } catch (error) {
        fail();
        throw error;
      }
    })();
    return this.connecting;
  }

  async subscribe(room, listener) {
    await this.connect();
    let listeners = this.listeners.get(room);
    if (!listeners) this.listeners.set(room, listeners = new Set());
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (!listeners.size && this.listeners.get(room) === listeners) this.listeners.delete(room);
    };
  }

  async run(room, operation, id, connection, ...args) {
    const client = await this.connect();
    const result = await client.withAbortSignal(AbortSignal.timeout(5000)).eval(SCRIPT, {
      keys: [`${this.prefix}:room:${room}`],
      arguments: [`${this.prefix}:events`, room, operation, id, connection, ...args],
    });
    return JSON.parse(result);
  }

  async health() {
    const client = await this.connect();
    return await client.withAbortSignal(AbortSignal.timeout(5000)).ping() === 'PONG';
  }

  close() {
    const clients = this.clients;
    this.clients = null;
    this.connecting = null;
    if (clients) for (const client of clients) if (client.isOpen) client.destroy();
  }
}

module.exports = { RedisRooms };
