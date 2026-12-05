'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { runInNewContext } = require('node:vm');
const path = require('node:path');
const source = readFileSync(path.join(__dirname, '../public/sw.js'), 'utf8');
function requestAsset(caches, fetch, overrides = {}) {
  const handlers = {};
  runInNewContext(source, { URL, Response, caches, fetch, self: {
    location: { origin: 'https://example.test' },
    addEventListener(type, handler) { handlers[type] = handler; },
  } });
  let response;
  handlers.fetch({ request: { url: 'https://example.test/app.js?v=6', method: 'GET', mode: 'cors', ...overrides }, respondWith(value) { response = value; } });
  return response;
}
const fail = async () => { throw new Error('Unavailable'); };
test('cache open or write failures do not discard a successful network response', async () => {
  for (const caches of [{ open: fail }, { open: async () => ({ put: fail }) }]) {
    const response = await requestAsset(caches, async () => new Response('fresh'));
    assert.equal(await response.text(), 'fresh');
  }
});
test('offline requests use the cached asset or return a network error', async () => {
  const cached = await requestAsset({ open: async () => ({ match: async () => new Response('cached') }) }, fail);
  assert.equal(await cached.text(), 'cached');
  const unavailable = await requestAsset({ open: fail }, fail);
  assert.equal(unavailable.type, 'error');
});

test('offline cache lookup failures return a network error', async () => {
  const response = await requestAsset({ open: async () => ({ match: fail }) }, fail);
  assert.equal(response.type, 'error');
});

test('non-asset, cross-origin, non-GET and range requests bypass the service worker', () => {
  for (const overrides of [
    { url: 'https://example.test/api/status' },
    { url: 'https://other.test/app.js?v=6' },
    { method: 'POST' },
    { headers: new Headers({ Range: 'bytes=0-9' }) },
  ]) {
    assert.equal(requestAsset({ open: fail }, fail, overrides), undefined);
  }
});

test('direct asset navigation does not overwrite the offline app shell', async () => {
  const keys = [];
  const caches = { open: async () => ({ put: async key => keys.push(key), match: async key => {
    keys.push(key);
    return new Response('cached');
  } }) };
  const asset = { url: 'https://example.test/app.js?v=6', mode: 'navigate' };
  const page = { url: 'https://example.test/index.html', mode: 'navigate' };
  await requestAsset(caches, async () => new Response('script'), asset);
  await requestAsset(caches, async () => new Response('page'), page);
  await requestAsset(caches, fail, asset);
  await requestAsset(caches, fail, page);
  assert.deepEqual(keys.map(key => typeof key === 'string' ? key : key.url), [asset.url, '/', asset.url, '/']);
});
