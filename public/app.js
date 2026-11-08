'use strict';

const APP_VERSION = '5';

const devices = document.querySelector('#devices');
const status = document.querySelector('#status');
const empty = document.querySelector('#empty');
const nameLabel = document.querySelector('#name');
const countLabel = document.querySelector('#device-count');
const network = document.querySelector('#network');
const networkLabel = document.querySelector('#network-label');
const peers = new Map();
const transfers = new Map();
const pendingSignals = new Map();
const sessionToken = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
const transferList = document.querySelector('#transfers');
const compose = document.querySelector('#compose');
const filesInput = document.querySelector('#files');
const messageInput = document.querySelector('#message');
const composeError = document.querySelector('#compose-error');
const receiveDialog = document.querySelector('#receive');
const incomingQueue = [];
let activeReceipt;
const CHUNK_SIZE = 16 * 1024 - 4;
const MAX_FILE_SIZE = 256 * 1024 * 1024;
let selectedPeer;
let wakeLock;
let fileBatchActive = false;
let joinUrls = [location.origin + '/'];
let socket;
let retry;
let attempts = 0;
let probeTimer;

function render() {
  devices.replaceChildren();
  const connected = [...peers.values()].filter(peer => peer.online && peer.version === APP_VERSION);
  for (const peer of connected) {
    const card = document.createElement('button');
    card.type = 'button';
    card.disabled = peer.online === false;
    card.setAttribute('aria-label', `Send files or text to ${peer.name}`);
    card.addEventListener('click', () => {
      if (peer.version !== APP_VERSION) {
        status.hidden = false;
        status.textContent = `Refresh AstraDrop on ${peer.name}. It is running an older version.`;
        return;
      }
      selectedPeer = peer.id;
      document.querySelector('#compose-title').textContent = `Send to ${peer.name}`;
      composeError.textContent = '';
      compose.showModal();
    });
    card.className = 'device';
    const avatar = document.createElement('span');
    avatar.className = 'avatar';
    avatar.textContent = peer.name.split(' ').slice(0, 2).map(word => word[0]).join('');
    avatar.setAttribute('aria-hidden', 'true');
    const label = document.createElement('strong');
    label.textContent = peer.name;
    const detail = document.createElement('span');
    detail.className = 'device-detail';
    detail.textContent = peer.online === false ? 'Reconnecting…' : peer.version !== APP_VERSION ? 'Refresh this device' : 'Tap to share';
    card.append(avatar, label, detail);
    devices.append(card);
  }
  empty.hidden = connected.length > 0 || socket?.readyState !== WebSocket.OPEN;
  countLabel.textContent = String(connected.length).padStart(2, '0');
}

function connect() {
  clearTimeout(retry);
  if (socket && [WebSocket.OPEN, WebSocket.CONNECTING].includes(socket.readyState)) return;
  const connection = new WebSocket(`${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/ws?session=${sessionToken}&v=${APP_VERSION}`);
  socket = connection;
  socket.addEventListener('message', event => {
    if (socket !== connection) return;
    let message;
    try { message = JSON.parse(event.data); } catch { return; }
    if (message.type === 'pong') { clearTimeout(probeTimer); return; }
    if (message.type === 'welcome') {
      if (message.version !== APP_VERSION) {
        status.hidden = false;
        status.textContent = 'An update is available. Close this page and reopen AstraDrop on both devices.';
        return;
      }
      attempts = 0;
      peers.clear();
      for (const peer of message.peers) peers.set(peer.id, peer);
      nameLabel.textContent = message.self.name;
      if (['localhost', '127.0.0.1', '[::1]'].includes(location.hostname) && message.joinUrls?.length) joinUrls = message.joinUrls;
      network.dataset.connected = 'true';
      networkLabel.textContent = 'You’re connected';
      status.textContent = '';
      status.hidden = true;
      flushSignals();
      syncTransfers();
    } else if (message.type === 'peer-joined') {
      peers.set(message.peer.id, message.peer);
      if ([...peers.values()].every(peer => peer.version === APP_VERSION)) status.hidden = true;
      flushSignals();
      syncTransfers(message.peer.id);
    } else if (message.type === 'peer-offline') {
      const peer = peers.get(message.id);
      if (peer) peer.online = false;
      pauseTransfers(message.id);
    } else if (message.type === 'peer-left') {
      peers.delete(message.id);
      for (const job of transfers.values()) {
        if (job.peer === message.id && !job.finished) finish(job, 'Device disconnected. Keep both pages open and try again.', true);
      }
    } else if (message.type === 'signal') {
      handleSignal(message.from, message.signal).catch(error => {
        const job = transfers.get(message.signal?.id);
        if (job && !job.finished) {
          if (message.signal.kind?.startsWith('rtc-')) useRelay(job);
          else fail(job, error.message);
        }
      });
      return;
    } else if (message.type === 'relay') {
      const job = transfers.get(message.id);
      if (job && job.peer === message.from && !job.outgoing && job.accepted && !job.finished) {
        try {
          const bytes = Uint8Array.from(atob(message.data), char => char.charCodeAt(0));
          receiveChunk(job, message.seq, bytes);
        } catch (error) { fail(job, error.message); }
      }
      return;
    } else if (message.type === 'relay-error') {
      const job = transfers.get(message.id);
      if (job && !job.finished) fail(job, 'Recipient is too busy. Try again.');
      return;
    } else return;
    render();
  });
  socket.addEventListener('close', event => {
    if (socket !== connection) return;
    clearTimeout(probeTimer);
    console.warn('Signaling disconnected', event.code, event.reason);
    pauseTransfers();
    for (const peer of peers.values()) peer.online = false;
    render();
    nameLabel.textContent = 'reconnecting…';
    network.dataset.connected = 'false';
    networkLabel.textContent = 'Reconnecting';
    status.textContent = 'Connection lost. Reconnecting…';
    status.hidden = false;
    retry = setTimeout(connect, Math.min(1000 * 2 ** attempts++, 15000) + Math.random() * 500);
  });
  socket.addEventListener('error', () => connection.close());
}

function signal(job, data) {
  const message = { type: 'signal', to: job.peer, signal: { ...data, id: job.id } };
  if (socket?.readyState !== WebSocket.OPEN || peers.get(job.peer)?.online === false) {
    pendingSignals.set(`${job.id}:${data.kind}`, message);
    return;
  }
  if (!peers.has(job.peer)) throw new Error('Device is offline.');
  socket.send(JSON.stringify(message));
}

function flushSignals() {
  for (const [key, message] of pendingSignals) {
    if (socket?.readyState === WebSocket.OPEN && peers.get(message.to)?.online) {
      socket.send(JSON.stringify(message));
      pendingSignals.delete(key);
    }
  }
}

function pauseTransfers(peer) {
  for (const job of transfers.values()) {
    if (job.finished || (peer && job.peer !== peer)) continue;
    job.state.textContent = 'Reconnecting… Transfer paused.';
    job.pendingAck?.reject(new Error('Connection interrupted.'));
    touch(job, 90000);
  }
}

function syncTransfers(peer) {
  for (const job of transfers.values()) {
    if (job.finished || !job.outgoing || (peer && job.peer !== peer) || peers.get(job.peer)?.online === false) continue;
    if (!job.accepted) signal(job, { kind: 'offer', format: job.format, name: job.name, size: job.size, preview: job.preview });
    else if (job.format === 'text') signal(job, { kind: 'text', text: job.text });
    else if (job.sentAll) signal(job, { kind: 'end' });
  }
}

async function waitForConnection(job) {
  while (!job.finished && (socket?.readyState !== WebSocket.OPEN || peers.get(job.peer)?.online !== true)) {
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  if (job.finished) throw new Error('Transfer ended.');
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(label, action) {
  const node = element('button', 'action-button', label);
  node.type = 'button';
  node.addEventListener('click', action);
  return node;
}

function bytesLabel(size) {
  return size < 1024 ? `${size} B` : size < 1024 ** 2 ? `${(size / 1024).toFixed(1)} KB` : `${(size / 1024 ** 2).toFixed(1)} MB`;
}

function touch(job, delay = 60000) {
  clearTimeout(job.timer);
  job.timer = setTimeout(() => fail(job, 'Transfer timed out. Keep both screens awake and try again.'), delay);
}

function removeJob(job) {
  if (!job.finished) return;
  if (job.url) URL.revokeObjectURL(job.url);
  job.download = null;
  job.card.remove();
  transfers.delete(job.id);
  for (const key of pendingSignals.keys()) if (key.startsWith(`${job.id}:`)) pendingSignals.delete(key);
}

function createJob(peer, offer, outgoing) {
  if (transfers.size >= 40) {
    const oldest = [...transfers.values()].find(job => job.finished);
    if (oldest) removeJob(oldest);
  }
  const job = { ...offer, peer, outgoing, offset: 0, seq: 0, parts: [], candidates: [], mode: 'relay', finished: false };
  job.done = new Promise(resolve => { job.resolveDone = resolve; });
  job.card = element('article', 'transfer-card');
  const title = element('h3', '', `${outgoing ? 'To' : 'From'} ${peers.get(peer)?.name || 'nearby device'}`);
  const description = element('p', 'transfer-description', offer.format === 'file' ? offer.name : 'Text message');
  const size = element('p', 'transfer-size', bytesLabel(offer.size));
  job.state = element('p', 'transfer-state', outgoing ? 'Waiting for acceptance…' : 'Would you like to receive this?');
  job.progress = element('progress');
  job.progress.max = Math.max(1, offer.size || 1);
  job.progress.value = 0;
  job.progress.setAttribute('aria-label', `${outgoing ? 'Sending' : 'Receiving'} progress`);
  job.controls = element('div', 'transfer-actions');
  job.controls.append(button('Cancel', () => fail(job, 'Cancelled.')));
  job.card.append(title, description, size, job.state, job.progress, job.controls);
  if (!outgoing) {
    const preview = offer.preview ? element('img', 'transfer-preview') : element('div', 'transfer-preview file-symbol', offer.format === 'text' ? 'Aa' : offer.name.split('.').pop().slice(0, 8).toUpperCase());
    if (offer.preview) { preview.src = offer.preview; preview.alt = 'File thumbnail'; }
    job.card.prepend(preview);
    job.card.hidden = true;
  }
  transferList.prepend(job.card);
  transfers.set(job.id, job);
  touch(job, 120000);
  return job;
}

function updateProgress(job) {
  job.progress.value = job.offset;
  const percent = job.size ? Math.floor(job.offset / job.size * 100) : 100;
  job.state.textContent = `${job.outgoing ? 'Sending' : 'Receiving'} · ${percent}% · ${job.mode === 'direct' ? 'direct connection' : 'server relay'}`;
  touch(job);
}

function finish(job, text, failed = false) {
  if (job.finished) return;
  job.finished = true;
  releaseReceipt(job);
  job.success = !failed;
  clearTimeout(job.timer);
  clearTimeout(job.rtcTimer);
  job.openRTC?.(false);
  job.openRTC = null;
  job.pendingAck?.reject(new Error(text));
  job.pendingAck = null;
  job.pc?.close();
  job.reader?.abort();
  job.file = null;
  job.parts = [];
  job.state.textContent = text;
  job.card.dataset.failed = String(failed);
  if (!failed) job.progress.value = job.progress.max;
  job.controls.replaceChildren(button('Dismiss', () => removeJob(job)));
  job.resolveDone(!failed);
  if (![...transfers.values()].some(item => item.accepted && !item.finished)) releaseWakeLock();
}

function showReceipt() {
  if (activeReceipt) return;
  let job;
  while ((job = incomingQueue.shift())) {
    if (job.finished || job.accepted) continue;
    activeReceipt = job;
    job.card.hidden = false;
    receiveDialog.replaceChildren(element('h2', 'receive-heading', job.format === 'file' ? 'Incoming file' : 'Incoming message'), job.card);
    receiveDialog.showModal();
    return;
  }
}

function releaseReceipt(job) {
  if (activeReceipt !== job) return;
  job.card.hidden = false;
  transferList.prepend(job.card);
  receiveDialog.close();
  activeReceipt = null;
  queueMicrotask(showReceipt);
}

receiveDialog.addEventListener('cancel', event => {
  event.preventDefault();
  if (activeReceipt) fail(activeReceipt, 'Declined.');
});

function makePreview(file) {
  if (!/^image\/(png|jpeg|webp|gif)$/.test(file.type) || file.size > 8 * 1024 * 1024) return Promise.resolve(undefined);
  return new Promise(resolve => {
    const url = URL.createObjectURL(file);
    const image = new Image();
    let ended = false;
    const done = value => { if (ended) return; ended = true; clearTimeout(timer); URL.revokeObjectURL(url); image.src = ''; resolve(value); };
    const timer = setTimeout(() => done(), 1500);
    image.onerror = () => done();
    image.onload = () => {
      try {
        const canvas = document.createElement('canvas');
        const ratio = Math.min(1, 240 / Math.max(image.naturalWidth, image.naturalHeight));
        canvas.width = Math.max(1, Math.round(image.naturalWidth * ratio));
        canvas.height = Math.max(1, Math.round(image.naturalHeight * ratio));
        canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
        const data = canvas.toDataURL('image/jpeg', .6);
        done(data.length <= 16000 ? data : undefined);
      } catch { done(); }
    };
    image.src = url;
  });
}

function fail(job, text) {
  if (job.finished) return;
  try { signal(job, { kind: 'cancel', reason: text }); } catch {}
  finish(job, text, true);
}

async function holdWakeLock() {
  if (!navigator.wakeLock || wakeLock || document.hidden) return;
  try { wakeLock = await navigator.wakeLock.request('screen'); wakeLock.addEventListener('release', () => { wakeLock = null; }); } catch {}
}

function releaseWakeLock() {
  if (wakeLock) { wakeLock.release().catch(() => {}); wakeLock = null; }
}

function useRelay(job) {
  if (job.finished || job.sentAll) return;
  const wasDirect = job.mode === 'direct';
  job.forceRelay = true;
  job.mode = 'relay';
  clearTimeout(job.rtcTimer);
  job.openRTC?.(false);
  job.openRTC = null;
  if (wasDirect) job.pendingAck?.reject(new Error('Direct connection interrupted.'));
  if (!job.finished && job.accepted) {
    job.state.textContent = 'Using server relay…';
    try { signal(job, { kind: 'relay-mode' }); } catch {}
  }
}

function makeRTC(job) {
  const pc = new RTCPeerConnection({ iceServers: [] });
  job.pc = pc;
  pc.onicecandidate = event => {
    if (event.candidate && !job.finished) {
      try { signal(job, { kind: 'rtc-candidate', candidate: event.candidate.toJSON() }); } catch {}
    }
  };
  pc.onconnectionstatechange = () => {
    if (!job.finished && ['failed', 'disconnected'].includes(pc.connectionState)) useRelay(job);
  };
  pc.ondatachannel = event => {
    if (job.outgoing || job.channel) { event.channel.close(); return; }
    wireChannel(job, event.channel);
  };
  return pc;
}

function wireChannel(job, channel) {
  job.channel = channel;
  channel.binaryType = 'arraybuffer';
  channel.bufferedAmountLowThreshold = CHUNK_SIZE * 4;
  channel.onopen = () => {
    if (job.finished || job.forceRelay) { channel.close(); return; }
    job.mode = 'direct';
    clearTimeout(job.rtcTimer);
    job.openRTC?.(true);
    job.openRTC = null;
  };
  channel.onclose = () => { if (!job.finished && job.mode === 'direct') useRelay(job); };
  channel.onerror = () => { if (!job.finished) useRelay(job); };
  let receiveQueue = Promise.resolve();
  channel.onmessage = event => {
    receiveQueue = receiveQueue.then(async () => {
      if (job.finished || job.outgoing || !job.accepted) return;
      const data = event.data instanceof Blob ? await readBlob(event.data, job) : event.data;
      const bytes = data instanceof ArrayBuffer ? new Uint8Array(data)
        : ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : null;
      if (!bytes || bytes.length < 5 || bytes.length > CHUNK_SIZE + 4) {
        // Request retransmission over WebSocket if a browser delivers an incompatible frame.
        useRelay(job);
        return;
      }
      receiveChunk(job, new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0), bytes.subarray(4));
    }).catch(error => fail(job, error.message));
  };
}

async function flushCandidates(job) {
  if (!job.pc?.remoteDescription) return;
  for (const candidate of job.candidates.splice(0)) await job.pc.addIceCandidate(candidate);
}

async function startRTC(job) {
  if (!window.RTCPeerConnection) return false;
  const opened = new Promise(resolve => { job.openRTC = resolve; });
  job.rtcTimer = setTimeout(() => useRelay(job), 5000);
  // Race the entire negotiation, including Safari's createOffer/setLocalDescription.
  // A stuck browser promise must never prevent the five-second relay fallback.
  (async () => {
    const pc = makeRTC(job);
    wireChannel(job, pc.createDataChannel('file', { ordered: true }));
    await pc.setLocalDescription(await pc.createOffer());
    if (job.finished || job.forceRelay) return;
    signal(job, { kind: 'rtc-offer', sdp: pc.localDescription });
  })().catch(() => useRelay(job));
  return opened;
}

function waitAck(job, seq, delay) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => job.pendingAck?.reject(new Error('Recipient stopped responding.')), delay);
    job.pendingAck = {
      seq,
      resolve: () => { clearTimeout(timer); job.pendingAck = null; resolve(); },
      reject: error => { clearTimeout(timer); job.pendingAck = null; reject(error); },
    };
  });
}

async function drain(job, transport, limit) {
  const started = Date.now();
  while (transport.bufferedAmount > limit) {
    if (job.finished || Date.now() - started > 15000) throw new Error('Connection is too slow. Try again.');
    if (transport === socket ? transport.readyState !== WebSocket.OPEN : transport.readyState !== 'open') throw new Error('Connection closed.');
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

async function sendChunk(job, seq, bytes) {
  let retries = 0;
  while (!job.finished) {
    await waitForConnection(job);
    if (job.finished) throw new Error('Transfer ended.');
    const direct = job.mode === 'direct' && job.channel?.readyState === 'open';
    const transport = direct ? job.channel : socket;
    await drain(job, transport, CHUNK_SIZE * 8);
    const ack = waitAck(job, seq, direct ? 5000 : 20000);
    try {
      if (direct) {
        const frame = new Uint8Array(bytes.length + 4);
        new DataView(frame.buffer).setUint32(0, seq);
        frame.set(bytes, 4);
        job.channel.send(frame.buffer);
      } else {
        if (socket.readyState !== WebSocket.OPEN) throw new Error('Connection lost.');
        let binary = '';
        for (const byte of bytes) binary += String.fromCharCode(byte);
        socket.send(JSON.stringify({ type: 'relay', to: job.peer, id: job.id, seq, data: btoa(binary) }));
      }
    } catch (error) { job.pendingAck?.reject(error); }
    try { await ack; return; } catch (error) {
      if (job.finished) throw error;
      if (direct) { useRelay(job); continue; }
      if (socket?.readyState !== WebSocket.OPEN || peers.get(job.peer)?.online === false) continue;
      if (++retries > 2) throw error;
    }
  }
  throw new Error('Transfer ended.');
}

function readBlob(blob, job) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    job.reader = reader;
    const timer = setTimeout(() => reader.abort(), 15000);
    const cleanup = () => { clearTimeout(timer); if (job.reader === reader) job.reader = null; };
    reader.onload = () => { cleanup(); resolve(reader.result); };
    reader.onerror = () => { cleanup(); reject(new Error('Could not read this file. Save it on your device and select it again.')); };
    reader.onabort = () => { cleanup(); reject(new Error('File reading stopped. Save it on your device and select it again.')); };
    try { reader.readAsArrayBuffer(blob); } catch (error) { cleanup(); reject(error); }
  });
}

async function sendFile(job) {
  await startRTC(job);
  if (job.finished) return;
  if (job.mode !== 'direct') useRelay(job);
  updateProgress(job);
  let seq = 0;
  while (job.offset < job.size && !job.finished) {
    if (job.offset === 0) job.state.textContent = 'Opening file…';
    const expected = Math.min(CHUNK_SIZE, job.size - job.offset);
    const bytes = new Uint8Array(await readBlob(job.file.slice(job.offset, job.offset + expected), job));
    if (job.finished) return;
    if (bytes.length !== expected) throw new Error('This file could not be read completely. Save it on your device and select it again.');
    await sendChunk(job, seq++, bytes);
    if (job.finished) return;
    job.offset += bytes.length;
    updateProgress(job);
  }
  if (!job.finished) {
    job.sentAll = true;
    job.state.textContent = 'Confirming receipt…';
    signal(job, { kind: 'end' });
  }
}

function receiveChunk(job, seq, bytes) {
  if (job.finished || !job.accepted || job.format !== 'file') return;
  // Re-acknowledge an in-flight direct chunk retried over the relay; never append it twice.
  if (seq < job.seq) { signal(job, { kind: 'ack', seq }); return; }
  if (seq !== job.seq || !bytes.length || bytes.length > CHUNK_SIZE || job.offset + bytes.length > job.size) throw new Error('File chunk is out of order or exceeds the announced size.');
  job.parts.push(bytes);
  job.offset += bytes.length;
  job.seq++;
  updateProgress(job);
  signal(job, { kind: 'ack', seq });
}

function showFile(job) {
  job.download = new Blob(job.parts, { type: 'application/octet-stream' });
  job.url = URL.createObjectURL(job.download);
  finish(job, 'Received. Save or share your file.');
  const link = element('a', 'action-button primary-button', 'Save file');
  link.href = job.url;
  link.download = job.name;
  job.controls.prepend(link);
  try { if (navigator.canShare && navigator.share) {
    const file = new File([job.download], job.name, { type: 'application/octet-stream' });
    if (navigator.canShare({ files: [file] })) {
      job.controls.prepend(button('Share / Save to Files', async () => {
        try { await navigator.share({ files: [file] }); }
        catch (error) { if (error.name !== 'AbortError') job.state.textContent = 'Sharing unavailable. Use Save file instead.'; }
      }));
    }
  } } catch { /* The download link remains available when file sharing is unsupported. */ }
}

async function handleSignal(peer, data) {
  if (!peers.has(peer) || !data || typeof data.id !== 'string' || !/^[a-f0-9-]{16,80}$/i.test(data.id)) return;
  if (data.kind === 'offer') {
    const existing = transfers.get(data.id);
    if (existing) {
      if (existing.peer !== peer || existing.outgoing) return;
      if (existing.finished) signal(existing, { kind: existing.success ? 'complete' : 'cancel' });
      else if (existing.accepted) signal(existing, { kind: 'accept' });
      return;
    }
    if (!['file', 'text'].includes(data.format) || !Number.isSafeInteger(data.size) || data.size < 0
      || data.size > (data.format === 'file' ? MAX_FILE_SIZE : 64000)) return;
    const active = [...transfers.values()].filter(job => !job.finished);
    const reserved = [...transfers.values()].filter(job => !job.outgoing && (!job.finished || job.download)).reduce((sum, job) => sum + job.size, 0);
    if (active.length >= 4 || reserved + data.size > MAX_FILE_SIZE) {
      signal({ peer, id: data.id }, { kind: 'reject', reason: 'Receiver is busy. Dismiss saved files or try again.' });
      return;
    }
    const name = typeof data.name === 'string' ? data.name.replace(/[\\/\u0000-\u001f]/g, '_').slice(0, 200) : 'download';
    const preview = typeof data.preview === 'string' && data.preview.length <= 16000 && /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(data.preview) ? data.preview : undefined;
    const job = createJob(peer, { id: data.id, format: data.format, size: data.size, name: name || 'download', preview }, false);
    job.controls.replaceChildren(button('Accept', () => {
      if (job.finished || job.accepted) return;
      job.accepted = true;
      releaseReceipt(job);
      job.controls.replaceChildren(button('Cancel', () => fail(job, 'Cancelled.')));
      job.state.textContent = 'Connecting to sender…';
      touch(job);
      holdWakeLock();
      try { signal(job, { kind: 'accept' }); } catch (error) { fail(job, error.message); }
    }), button('Decline', () => fail(job, 'Declined.')));
    incomingQueue.push(job);
    showReceipt();
    return;
  }
  const job = transfers.get(data.id);
  if (!job || job.peer !== peer) return;
  if (job.finished) {
    if (!job.outgoing && job.success && ['end', 'text'].includes(data.kind)) signal(job, { kind: 'complete' });
    return;
  }
  if (data.kind === 'cancel' || data.kind === 'reject') {
    finish(job, typeof data.reason === 'string' ? data.reason.slice(0, 200) : 'Cancelled by the other device.', true);
    return;
  }
  if (data.kind === 'accept' && job.outgoing && !job.accepted) {
    job.accepted = true;
    touch(job);
    holdWakeLock();
    if (job.format === 'text') signal(job, { kind: 'text', text: job.text });
    else sendFile(job).catch(error => fail(job, error.message));
    return;
  }
  if (!job.accepted) return;
  if (data.kind === 'ack' && job.outgoing && job.pendingAck?.seq === data.seq) { job.pendingAck.resolve(); return; }
  if (data.kind === 'complete' && job.outgoing) {
    if (job.format === 'file' && job.offset !== job.size) return;
    finish(job, 'Delivered. The other device has received it.');
  } else if (data.kind === 'text' && !job.outgoing && job.format === 'text') {
    if (typeof data.text !== 'string' || data.text.length > 16000 || new TextEncoder().encode(data.text).length !== job.size) throw new Error('Invalid message size.');
    signal(job, { kind: 'complete' });
    finish(job, 'Message received.');
    const content = element('pre', 'received-text', data.text);
    job.card.insertBefore(content, job.controls);
    if (navigator.clipboard?.writeText) job.controls.prepend(button('Copy text', async () => {
      try { await navigator.clipboard.writeText(data.text); job.state.textContent = 'Copied to clipboard.'; }
      catch { job.state.textContent = 'Select the message to copy it.'; }
    }));
  } else if (data.kind === 'end' && !job.outgoing && job.format === 'file') {
    if (job.offset !== job.size) throw new Error('Incomplete file. Please send it again.');
    showFile(job);
    signal(job, { kind: 'complete' });
  } else if (data.kind === 'relay-mode') {
    job.forceRelay = true;
    const wasDirect = job.mode === 'direct';
    job.mode = 'relay';
    clearTimeout(job.rtcTimer);
    job.openRTC?.(false);
    job.openRTC = null;
    if (wasDirect && job.outgoing) job.pendingAck?.reject(new Error('Switching to relay.'));
  } else if (data.kind === 'rtc-offer' && !job.outgoing && job.format === 'file' && !job.pc && !job.forceRelay) {
    if (!window.RTCPeerConnection) { useRelay(job); return; }
    const pc = makeRTC(job);
    await pc.setRemoteDescription(data.sdp);
    await flushCandidates(job);
    await pc.setLocalDescription(await pc.createAnswer());
    if (!job.finished) signal(job, { kind: 'rtc-answer', sdp: pc.localDescription });
  } else if (data.kind === 'rtc-answer' && job.outgoing && job.pc && !job.pc.remoteDescription && !job.forceRelay) {
    await job.pc.setRemoteDescription(data.sdp);
    await flushCandidates(job);
  } else if (data.kind === 'rtc-candidate' && !job.forceRelay && data.candidate) {
    if (job.candidates.length >= 64) return;
    job.candidates.push(data.candidate);
    await flushCandidates(job);
  }
}

document.querySelector('#close-compose').addEventListener('click', () => compose.close());
filesInput.addEventListener('change', () => {
  const files = fileBatchActive ? [] : [...filesInput.files];
  document.querySelector('#file-selection').textContent = files.length ? `${files.length} file${files.length === 1 ? '' : 's'} · ${bytesLabel(files.reduce((sum, file) => sum + file.size, 0))}` : 'No files selected';
});
document.querySelector('#send-form').addEventListener('submit', async event => {
  event.preventDefault();
  const peer = selectedPeer;
  const files = fileBatchActive ? [] : [...filesInput.files];
  const text = messageInput.value;
  if (!peers.has(peer) || socket?.readyState !== WebSocket.OPEN) { composeError.textContent = 'That device is offline. Reconnect and try again.'; return; }
  if (!files.length && !text.trim()) { composeError.textContent = 'Choose a file or write a message first.'; return; }
  if (files.some(file => file.size > MAX_FILE_SIZE)) { composeError.textContent = 'Each file must be 256 MB or smaller.'; return; }
  if ([...transfers.values()].filter(job => !job.finished).length >= 4) { composeError.textContent = 'Finish or cancel an existing transfer first.'; return; }
  compose.close();
  if (files.length) {
    fileBatchActive = true;
    filesInput.disabled = true;
    document.querySelector('#file-selection').textContent = 'Sending selected files…';
  }
  messageInput.value = '';
  const items = [...(text.trim() ? [{ format: 'text', text, size: new TextEncoder().encode(text).length }] : []), ...files.map(file => ({ format: 'file', file, name: file.name, size: file.size }))];
  try { for (const item of items) {
    if (!peers.has(peer) || socket?.readyState !== WebSocket.OPEN) break;
    const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
    const job = createJob(peer, { ...item, id }, true);
    try {
      if (job.file) job.preview = await makePreview(job.file);
      if (!job.finished) signal(job, { kind: 'offer', format: job.format, name: job.name, size: job.size, preview: job.preview });
    }
    catch (error) { fail(job, error.message); }
    if (!await job.done) break;
  } } finally {
    // Safari must retain the native selection until every file has been read.
    if (files.length) {
      fileBatchActive = false;
      filesInput.disabled = false;
      filesInput.value = '';
      document.querySelector('#file-selection').textContent = 'No files selected';
    }
  }
});

const joinDialog = document.querySelector('#join');
document.querySelector('#close-join').addEventListener('click', () => joinDialog.close());
document.querySelector('#add-device').addEventListener('click', () => {
  const links = document.querySelector('#join-links');
  links.replaceChildren();
  for (const url of joinUrls) {
    const parsed = new URL(url);
    if (!['http:', 'https:'].includes(parsed.protocol)) continue;
    const input = element('input', 'join-address');
    input.value = parsed.href;
    input.readOnly = true;
    input.setAttribute('aria-label', 'Address to open on another device');
    input.addEventListener('click', () => input.select());
    links.append(input, button('Copy address', async () => {
      try {
        if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(input.value);
        else { input.focus(); input.select(); if (!document.execCommand('copy')) throw new Error('Select the address to copy.'); }
        document.querySelector('#join-status').textContent = 'Copied';
      } catch { input.focus(); input.select(); document.querySelector('#join-status').textContent = 'Select and copy the address.'; }
    }));
  }
  document.querySelector('#join-status').textContent = '';
  joinDialog.showModal();
});

let installPrompt;
const installDialog = document.querySelector('#install');
const installButton = document.querySelector('#install-app');
const standalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
installButton.hidden = standalone();
window.addEventListener('beforeinstallprompt', event => { event.preventDefault(); installPrompt = event; installButton.hidden = false; });
window.addEventListener('appinstalled', () => { installButton.hidden = true; installPrompt = null; });
document.querySelector('#close-install').addEventListener('click', () => installDialog.close());
installButton.addEventListener('click', async () => {
  if (installPrompt) { await installPrompt.prompt(); await installPrompt.userChoice; installPrompt = null; return; }
  document.querySelector('#install-instructions').textContent = !isSecureContext
    ? 'Open the secure HTTPS address on this device first, then tap Install.'
    : /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
      ? 'In Safari, tap Share, then Add to Home Screen. Enable Open as Web App if offered, then tap Add.'
      : 'In Chrome, open the browser menu and choose Install app or Add to Home screen. If Mi Browser does not offer installation, open this address in Chrome.';
  installDialog.showModal();
});
if ('serviceWorker' in navigator && isSecureContext) {
  navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' }).catch(error => console.warn('Offline setup unavailable', error));
}

window.addEventListener('beforeunload', event => {
  if ([...transfers.values()].some(job => !job.finished)) { event.preventDefault(); event.returnValue = ''; }
});
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && [...transfers.values()].some(job => job.accepted && !job.finished)) holdWakeLock();
});
window.addEventListener('online', connect);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  connect();
  if (socket?.readyState === WebSocket.OPEN) {
    clearTimeout(probeTimer);
    const connection = socket;
    connection.send(JSON.stringify({ type: 'ping' }));
    probeTimer = setTimeout(() => {
      if (socket !== connection) return;
      connection.close();
      connect();
    }, 5000);
  }
});
connect();
