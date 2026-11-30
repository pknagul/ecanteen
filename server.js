'use strict';
/**
 * ECANTEEN backend - zero dependencies (Node 20+).
 *
 * REST API
 *   GET   /api/health                 liveness check (used by Render + Docker)
 *   GET   /api/state?name=&since=     menu, payment info, queue stats, orders
 *                                     (staff token -> all orders, else only the named student's)
 *   POST  /api/orders                 place an order (prices are computed on the server)
 *   PATCH /api/orders/:id             staff: change status
 *   PUT   /api/menu                   staff: replace the menu
 *   PUT   /api/pay                    staff: save UPI id / QR image
 *   POST  /api/login                  staff login -> signed token
 */
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const STATUSES = ['Received', 'Preparing', 'Ready', 'Delivered'];
const MAX_ORDERS = 5000;
const TOKEN_TTL_MS = 12 * 60 * 60 * 1000;

const DEFAULT_STAFF = {
  STAFF01: { pw: '1234', name: 'Lakshmi' },
  STAFF02: { pw: '5678', name: 'Ravi' },
};

/* ---------- config helpers ---------- */

function parseStaff(raw) {
  if (!raw) return DEFAULT_STAFF;
  try {
    const obj = JSON.parse(raw);
    const out = {};
    for (const [id, v] of Object.entries(obj)) {
      if (v && typeof v.pw === 'string' && typeof v.name === 'string') out[id.toUpperCase()] = v;
    }
    return Object.keys(out).length ? out : DEFAULT_STAFF;
  } catch {
    console.warn('STAFF_USERS is not valid JSON; using defaults');
    return DEFAULT_STAFF;
  }
}

function writableDir(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.accessSync(dir, fs.constants.W_OK);
    return dir;
  } catch {
    const fallback = path.join(os.tmpdir(), 'ecanteen-data');
    fs.mkdirSync(fallback, { recursive: true });
    console.warn(`DATA_DIR ${dir} is not writable, using ${fallback}`);
    return fallback;
  }
}

function defaultPublicDir() {
  const dist = path.join(__dirname, 'dist', 'public');
  return fs.existsSync(path.join(dist, 'index.html')) ? dist : path.join(__dirname, 'public');
}

/* ---------- storage (JSON file, atomic writes) ---------- */

function openStore(dataDir) {
  const file = path.join(dataDir, 'db.json');
  let db;
  try {
    db = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    const menu = JSON.parse(fs.readFileSync(path.join(__dirname, 'seed', 'menu.json'), 'utf8'));
    db = { version: 1, seq: 100, menu, orders: [], pay: { qr: '', upi: '' } };
  }
  const save = () => {
    db.version++;
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(db));
    fs.renameSync(tmp, file);
  };
  return { db, save };
}

/* ---------- auth (stateless HMAC token) ---------- */

const b64 = (s) => Buffer.from(s).toString('base64url');
const sign = (secret, data) => crypto.createHmac('sha256', secret).update(data).digest('base64url');

function makeToken(secret, user) {
  const body = b64(JSON.stringify({ id: user.id, name: user.name, exp: Date.now() + TOKEN_TTL_MS }));
  return body + '.' + sign(secret, body);
}

function readToken(secret, header) {
  const m = /^Bearer (.+)$/.exec(header || '');
  if (!m) return null;
  const [body, sig] = m[1].split('.');
  if (!body || !sig) return null;
  const good = sign(secret, body);
  if (sig.length !== good.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good))) return null;
  try {
    const p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    return p.exp > Date.now() ? p : null;
  } catch {
    return null;
  }
}

function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

/* ---------- validation ---------- */

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
const bad = (msg) => new HttpError(400, msg);
const isStr = (v, min, max) => typeof v === 'string' && v.trim().length >= min && v.length <= max;
const isImg = (v, max) => v === '' || (typeof v === 'string' && v.length <= max && v.startsWith('data:image/'));

function cleanMenu(input) {
  if (!Array.isArray(input) || input.length > 200) throw bad('menu must be an array of at most 200 items');
  const seen = new Set();
  return input.map((m) => {
    if (!m || typeof m !== 'object') throw bad('invalid menu item');
    if (!isStr(m.id, 1, 40) || seen.has(m.id)) throw bad('menu item needs a unique id');
    seen.add(m.id);
    if (!isStr(m.name, 1, 80)) throw bad('menu item needs a name');
    if (!isStr(m.cat, 1, 40)) throw bad('menu item needs a category');
    if (typeof m.price !== 'number' || !Number.isFinite(m.price) || m.price < 0 || m.price > 100000) throw bad('invalid price');
    const item = {
      id: m.id,
      name: m.name.trim(),
      price: m.price,
      cat: m.cat.trim(),
      em: typeof m.em === 'string' ? m.em.slice(0, 8) : '',
      desc: typeof m.desc === 'string' ? m.desc.slice(0, 300) : '',
      on: m.on !== false,
    };
    if (m.img !== undefined) {
      if (!isImg(m.img, 600000)) throw bad('invalid image');
      item.img = m.img; // undefined => the page uses its built-in default photo
    }
    return item;
  });
}

/* ---------- http helpers ---------- */

function send(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

function readJson(req, limit = 6 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new HttpError(413, 'Request too large'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(bad('Body must be valid JSON'));
      }
    });
    req.on('error', reject);
  });
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

function serveStatic(root, urlPath, res) {
  let rel;
  try {
    rel = decodeURIComponent(urlPath.split('?')[0]);
  } catch {
    return send(res, 400, { error: 'Bad path' });
  }
  let file = path.normalize(path.join(root, rel));
  if (!file.startsWith(root)) return send(res, 403, { error: 'Forbidden' });
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    if (path.extname(rel)) return send(res, 404, { error: 'Not found' });
    file = path.join(root, 'index.html');
  }
  const ext = path.extname(file).toLowerCase();
  res.writeHead(200, {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=3600',
  });
  fs.createReadStream(file).pipe(res);
}

/* ---------- the app ---------- */

function createServer(opts = {}) {
  const dataDir = writableDir(opts.dataDir || process.env.DATA_DIR || path.join(__dirname, 'data'));
  const publicDir = path.resolve(opts.publicDir || process.env.PUBLIC_DIR || defaultPublicDir());
  const secret = opts.secret || process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
  const staffUsers = opts.staff || parseStaff(process.env.STAFF_USERS);
  const { db, save } = openStore(dataDir);
  const attempts = new Map(); // ip -> {count, reset}

  const clientIp = (req) => String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();

  function limited(ip) {
    const now = Date.now();
    const a = attempts.get(ip);
    if (!a || a.reset < now) {
      attempts.set(ip, { count: 1, reset: now + 60_000 });
      return false;
    }
    a.count++;
    return a.count > 10;
  }

  const staffOnly = (req) => {
    const t = readToken(secret, req.headers.authorization);
    if (!t) throw new HttpError(401, 'Staff sign-in required');
    return t;
  };

  async function api(req, res, url) {
    const route = req.method + ' ' + url.pathname;

    if (route === 'GET /api/health') {
      return send(res, 200, { ok: true, uptime: Math.round(process.uptime()), orders: db.orders.length });
    }

    if (route === 'GET /api/state') {
      const since = Number(url.searchParams.get('since') || 0);
      if (since && since === db.version) return send(res, 200, { version: db.version, unchanged: true });
      const isStaff = !!readToken(secret, req.headers.authorization);
      const name = (url.searchParams.get('name') || '').trim().toLowerCase();
      const orders = isStaff
        ? db.orders
        : name
          ? db.orders.filter((o) => o.name.toLowerCase() === name)
          : [];
      const stats = {
        kitchen: db.orders.filter((o) => o.status === 'Received' || o.status === 'Preparing').length,
        ready: db.orders.filter((o) => o.status === 'Ready').length,
      };
      return send(res, 200, { version: db.version, menu: db.menu, pay: db.pay, stats, orders });
    }

    if (route === 'POST /api/login') {
      if (limited(clientIp(req))) throw new HttpError(429, 'Too many attempts. Try again in a minute.');
      const body = await readJson(req, 10_000);
      const id = String(body.id || '').trim().toUpperCase();
      const user = Object.hasOwn(staffUsers, id) ? staffUsers[id] : null;
      if (!user || !safeEqual(user.pw, body.pin ?? '')) throw new HttpError(401, 'Wrong staff ID or PIN');
      return send(res, 200, { token: makeToken(secret, { id, name: user.name }), id, name: user.name });
    }

    if (route === 'POST /api/orders') {
      const body = await readJson(req, 50_000);
      if (!isStr(body.name, 1, 60)) throw bad('Enter your name or roll number');
      if (!Array.isArray(body.items) || !body.items.length || body.items.length > 30) throw bad('Cart is empty');
      const lines = [];
      for (const it of body.items) {
        const m = db.menu.find((x) => x.id === it?.id);
        if (!m) throw bad('Unknown menu item');
        if (!m.on) throw bad(`${m.name} is sold out`);
        if (!Number.isInteger(it.qty) || it.qty < 1 || it.qty > 20) throw bad('Quantity must be 1 to 20');
        lines.push({ id: m.id, name: m.name, price: m.price, qty: it.qty });
      }
      const note = typeof body.note === 'string' ? body.note.trim().slice(0, 200) : '';
      const pay = body.pay && typeof body.pay === 'object' ? { ref: String(body.pay.ref || '').slice(0, 60) } : null;
      const order = {
        id: 'o' + Date.now() + crypto.randomBytes(3).toString('hex'),
        token: ++db.seq,
        name: body.name.trim(),
        items: lines,
        total: lines.reduce((s, l) => s + l.price * l.qty, 0),
        note,
        status: 'Received',
        time: Date.now(),
        pay,
      };
      db.orders.push(order);
      if (db.orders.length > MAX_ORDERS) db.orders.splice(0, db.orders.length - MAX_ORDERS);
      save();
      return send(res, 201, order);
    }

    const patch = /^\/api\/orders\/([\w-]+)$/.exec(url.pathname);
    if (req.method === 'PATCH' && patch) {
      staffOnly(req);
      const body = await readJson(req, 2_000);
      if (!STATUSES.includes(body.status)) throw bad('Invalid status');
      const order = db.orders.find((o) => o.id === patch[1]);
      if (!order) throw new HttpError(404, 'Order not found');
      order.status = body.status;
      save();
      return send(res, 200, order);
    }

    if (route === 'PUT /api/menu') {
      staffOnly(req);
      const body = await readJson(req);
      db.menu = cleanMenu(body.menu);
      save();
      return send(res, 200, { ok: true, count: db.menu.length });
    }

    if (route === 'PUT /api/pay') {
      staffOnly(req);
      const body = await readJson(req);
      const upi = typeof body.upi === 'string' ? body.upi.trim().slice(0, 80) : '';
      const qr = body.qr ?? '';
      if (!isImg(qr, 1_500_000)) throw bad('Invalid QR image');
      db.pay = { qr, upi };
      save();
      return send(res, 200, db.pay);
    }

    throw new HttpError(404, 'Not found');
  }

  return http.createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    try {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname.startsWith('/api/')) return await api(req, res, url);
      if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
      return serveStatic(publicDir, url.pathname, res);
    } catch (err) {
      if (err instanceof HttpError) return send(res, err.status, { error: err.message });
      console.error(err);
      return send(res, 500, { error: 'Server error' });
    }
  });
}

module.exports = { createServer, STATUSES };

if (require.main === module) {
  const port = Number(process.env.PORT) || 10000;
  createServer().listen(port, '0.0.0.0', () => console.log(`ECANTEEN listening on :${port}`));
}
