'use strict';

const devices = document.querySelector('#devices');
const status = document.querySelector('#status');
const empty = document.querySelector('#empty');
const nameLabel = document.querySelector('#name');
const countLabel = document.querySelector('#device-count');
const network = document.querySelector('#network');
const networkLabel = document.querySelector('#network-label');
const peers = new Map();
let socket;
let retry;
let attempts = 0;

function render() {
  devices.replaceChildren();
  for (const peer of peers.values()) {
    const card = document.createElement('div');
    card.className = 'device';
    const avatar = document.createElement('span');
    avatar.className = 'avatar';
    avatar.textContent = peer.name.split(' ').slice(0, 2).map(word => word[0]).join('');
    avatar.setAttribute('aria-hidden', 'true');
    const label = document.createElement('strong');
    label.textContent = peer.name;
    const detail = document.createElement('span');
    detail.className = 'device-detail';
    detail.textContent = 'Nearby device';
    card.append(avatar, label, detail);
    devices.append(card);
  }
  empty.hidden = peers.size > 0;
  countLabel.textContent = String(peers.size).padStart(2, '0');
  document.querySelector('.orbit').hidden = peers.size > 0;
}

function connect() {
  clearTimeout(retry);
  if (socket && [WebSocket.OPEN, WebSocket.CONNECTING].includes(socket.readyState)) return;
  socket = new WebSocket(`${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/ws`);
  socket.addEventListener('message', event => {
    let message;
    try { message = JSON.parse(event.data); } catch { return; }
    if (message.type === 'welcome') {
      attempts = 0;
      peers.clear();
      for (const peer of message.peers) peers.set(peer.id, peer);
      nameLabel.textContent = message.self.name;
      network.dataset.connected = 'true';
      networkLabel.textContent = 'You’re connected';
      status.textContent = 'Your network, a little more connected.';
    } else if (message.type === 'peer-joined') {
      peers.set(message.peer.id, message.peer);
    } else if (message.type === 'peer-left') {
      peers.delete(message.id);
    } else return;
    render();
  });
  socket.addEventListener('close', () => {
    peers.clear();
    render();
    nameLabel.textContent = 'reconnecting…';
    network.dataset.connected = 'false';
    networkLabel.textContent = 'Reconnecting';
    status.textContent = 'Connection lost · reconnecting…';
    retry = setTimeout(connect, Math.min(1000 * 2 ** attempts++, 15000) + Math.random() * 500);
  });
  socket.addEventListener('error', () => socket.close());
}

window.addEventListener('online', connect);
document.addEventListener('visibilitychange', () => { if (!document.hidden) connect(); });
connect();
