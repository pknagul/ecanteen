'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createServer } = require('../server');

let server, base, dir;
const staffAuth = {};

const call = async (method, url, body, headers = {}) => {
  const res = await fetch(base + url, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try { json = await res.clone().json(); } catch { /* not json */ }
  return { status: res.status, json, res };
};

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecanteen-test-'));
  server = createServer({ dataDir: dir, secret: 'test-secret', staff: { T1: { pw: '4321', name: 'Tester' } } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  const login = await call('POST', '/api/login', { id: 't1', pin: '4321' });
  staffAuth.Authorization = 'Bearer ' + login.json.token;
});

after(() => {
  server.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('health endpoint reports ok', async () => {
  const r = await call('GET', '/api/health');
  assert.equal(r.status, 200);
  assert.equal(r.json.ok, true);
});

test('serves the web app at /', async () => {
  const r = await fetch(base + '/');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /text\/html/);
  assert.match(await r.text(), /ECANTEEN/);
});

test('state returns the seeded menu and no orders for anonymous users', async () => {
  const r = await call('GET', '/api/state');
  assert.equal(r.status, 200);
  assert.equal(r.json.menu.length, 9);
  assert.deepEqual(r.json.orders, []);
  assert.equal(r.json.stats.kitchen, 0);
});

test('login rejects a wrong PIN and accepts the right one', async () => {
  assert.equal((await call('POST', '/api/login', { id: 'T1', pin: 'nope' })).status, 401);
  const ok = await call('POST', '/api/login', { id: 'T1', pin: '4321' });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.name, 'Tester');
});

test('staff endpoints require a valid token', async () => {
  assert.equal((await call('PUT', '/api/menu', { menu: [] })).status, 401);
  assert.equal((await call('PUT', '/api/pay', { upi: 'x@upi' })).status, 401);
  assert.equal((await call('PATCH', '/api/orders/abc', { status: 'Ready' })).status, 401);
  assert.equal((await call('PUT', '/api/menu', { menu: [] }, { Authorization: 'Bearer forged.token' })).status, 401);
});

test('order total is computed on the server, ignoring client prices', async () => {
  const r = await call('POST', '/api/orders', {
    name: 'CS101',
    items: [{ id: 'm1', qty: 2, price: 1 }, { id: 'm7', qty: 1 }],
    note: 'less spicy',
  });
  assert.equal(r.status, 201);
  assert.equal(r.json.total, 60 * 2 + 20);
  assert.equal(r.json.status, 'Received');
  assert.equal(r.json.token, 101);
});

test('order validation: unknown item, sold-out item, bad quantity, empty cart', async () => {
  assert.equal((await call('POST', '/api/orders', { name: 'a', items: [{ id: 'zzz', qty: 1 }] })).status, 400);
  const soldOut = await call('POST', '/api/orders', { name: 'a', items: [{ id: 'm6', qty: 1 }] });
  assert.equal(soldOut.status, 400);
  assert.match(soldOut.json.error, /sold out/);
  assert.equal((await call('POST', '/api/orders', { name: 'a', items: [{ id: 'm1', qty: 0 }] })).status, 400);
  assert.equal((await call('POST', '/api/orders', { name: 'a', items: [] })).status, 400);
  assert.equal((await call('POST', '/api/orders', { name: '', items: [{ id: 'm1', qty: 1 }] })).status, 400);
});

test('students only see their own orders; staff see all', async () => {
  await call('POST', '/api/orders', { name: 'Other', items: [{ id: 'm2', qty: 1 }] });
  const mine = await call('GET', '/api/state?name=cs101');
  assert.equal(mine.json.orders.length, 1);
  assert.equal(mine.json.orders[0].name, 'CS101');
  assert.equal(mine.json.stats.kitchen, 2);
  const all = await call('GET', '/api/state', undefined, staffAuth);
  assert.equal(all.json.orders.length, 2);
});

test('staff can move an order through the statuses', async () => {
  const state = await call('GET', '/api/state', undefined, staffAuth);
  const id = state.json.orders[0].id;
  assert.equal((await call('PATCH', '/api/orders/' + id, { status: 'Nonsense' }, staffAuth)).status, 400);
  const r = await call('PATCH', '/api/orders/' + id, { status: 'Ready' }, staffAuth);
  assert.equal(r.status, 200);
  assert.equal(r.json.status, 'Ready');
  assert.equal((await call('PATCH', '/api/orders/missing', { status: 'Ready' }, staffAuth)).status, 404);
});

test('state supports "since" so polling is cheap', async () => {
  const s = await call('GET', '/api/state');
  const again = await call('GET', '/api/state?since=' + s.json.version);
  assert.equal(again.json.unchanged, true);
});

test('staff can update the menu; invalid menus are rejected', async () => {
  const menu = (await call('GET', '/api/state')).json.menu;
  menu[5].on = true; // Samosa back in stock
  menu.push({ id: 'new1', name: 'Tea', price: 10, cat: 'Drinks', em: '🍵', desc: '', on: true });
  assert.equal((await call('PUT', '/api/menu', { menu }, staffAuth)).status, 200);
  const after = (await call('GET', '/api/state')).json.menu;
  assert.equal(after.length, 10);
  assert.equal(after[5].on, true);
  assert.equal((await call('PUT', '/api/menu', { menu: [{ id: 'x', name: 'Bad', price: -5, cat: 'c' }] }, staffAuth)).status, 400);
  assert.equal((await call('PUT', '/api/menu', { menu: [menu[0], menu[0]] }, staffAuth)).status, 400);
});

test('staff can save payment details', async () => {
  const r = await call('PUT', '/api/pay', { upi: 'canteen@upi', qr: '' }, staffAuth);
  assert.equal(r.status, 200);
  assert.equal((await call('GET', '/api/state')).json.pay.upi, 'canteen@upi');
  assert.equal((await call('PUT', '/api/pay', { upi: 'x', qr: 'http://evil' }, staffAuth)).status, 400);
});

test('data survives a restart (persisted to disk)', async () => {
  const s2 = createServer({ dataDir: dir, secret: 'test-secret' });
  await new Promise((r) => s2.listen(0, '127.0.0.1', r));
  const res = await fetch(`http://127.0.0.1:${s2.address().port}/api/state?name=cs101`);
  const json = await res.json();
  s2.close();
  assert.equal(json.orders.length, 1);
  assert.equal(json.pay.upi, 'canteen@upi');
});

test('path traversal and unknown API routes are refused', async () => {
  const r = await fetch(base + '/..%2f..%2fetc%2fpasswd');
  assert.ok([403, 404].includes(r.status));
  assert.equal((await call('GET', '/api/nope')).status, 404);
});

test('login is rate limited', async () => {
  let last;
  for (let i = 0; i < 12; i++) last = await call('POST', '/api/login', { id: 'T1', pin: 'wrong' });
  assert.equal(last.status, 429);
});
