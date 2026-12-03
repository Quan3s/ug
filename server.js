'use strict';

/**
 * UGPhone Remote Grid - single Node backend
 * - API: /api/devices, /api/session, /api/action, /api/trial, /api/share*,
 *        /api/health
 * - Static frontend from public/ (grid at /, fullscreen player at /ug)
 * - Decoder proxy /vendor/* (CDN, avoids CORS)
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const UG = require('./lib/ugphone');

const PORT = Number(process.env.PORT || 8080);
const PUBLIC = path.join(__dirname, 'public');
const CDN = 'https://yunapp-static.cdn.bcebos.com/common/';
const ALLOWED_VENDOR = new Set([
  'bgs-sdk.js', 'Decoderv3.min.js', 'DecoderH264v3.min.js',
  'ffmpeg.v2.min.js', 'vcodec-wasm-v1.wasm', 'faad2.min.js', 'vcodec-faad-v1.wasm',
]);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
};

function send(res, status, body, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...headers });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

async function readJson(req) {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  try { return JSON.parse(raw || '{}'); } catch { throw new Error('JSON không hợp lệ'); }
}

function parseCookie(input) {
  if (input && typeof input === 'object') return input;
  if (typeof input === 'string') {
    const text = input.trim();
    if (text.startsWith('{')) return JSON.parse(text);
    const out = {};
    for (const part of text.split(';')) {
      const i = part.indexOf('=');
      if (i < 0) continue;
      const k = part.slice(0, i).trim();
      let v = part.slice(i + 1).trim();
      try { v = decodeURIComponent(v); } catch {}
      out[k] = v;
    }
    return out;
  }
  throw new Error('Cookie không hợp lệ');
}

// device_apply starts a session on UGPhone's side, so only one request per
// account may be in flight at a time (otherwise the API returns 700702 / kicks
// the previous session).
const sessionLocks = new Map();
function withSessionLock(key, fn) {
  const previous = sessionLocks.get(key) || Promise.resolve();
  const run = previous.then(fn, fn);
  const tail = run.catch(() => {});
  sessionLocks.set(key, tail);
  tail.then(() => { if (sessionLocks.get(key) === tail) sessionLocks.delete(key); });
  return run;
}

function cookieKey(cookie) {
  return cookie['UGPHONE-Token'] || cookie['access-token'] || cookie['UGPHONE-ID'] || 'default';
}

// Fullscreen links are capabilities, not API keys: the browser never puts a
// cookie in the URL. A token maps to a stored cookie for a limited time.
const SHARE_TTL = 12 * 60 * 60 * 1000;
const shares = new Map();

function makeShareToken() {
  const hex = crypto.randomBytes(21).toString('hex');
  return `ug-${hex.slice(0, 14)}-${hex.slice(14, 29)}-${hex.slice(29)}`;
}

function pruneShares() {
  const now = Date.now();
  for (const [token, entry] of shares) {
    if (entry.expiresAt < now) shares.delete(token);
  }
  while (shares.size > 500) {
    const oldest = [...shares.entries()].sort((a, b) => a[1].createdAt - b[1].createdAt)[0];
    if (!oldest) break;
    shares.delete(oldest[0]);
  }
}

function registerShare(cookie, serviceId, device = {}) {
  pruneShares();
  const identity = `${cookieKey(cookie)}|${serviceId}`;
  for (const [token, entry] of shares) {
    if (entry.identity === identity && entry.expiresAt > Date.now()) {
      entry.device = device;
      return { token, expiresAt: entry.expiresAt };
    }
  }
  const token = makeShareToken();
  shares.set(token, {
    identity,
    cookie,
    serviceId,
    device,
    createdAt: Date.now(),
    expiresAt: Date.now() + SHARE_TTL,
  });
  return { token, expiresAt: Date.now() + SHARE_TTL };
}

function mapDevice(d) {
  return {
    service_id: d.service_id,
    client_id: d.client_id,
    alias_name: d.alias_name,
    device_id: d.device_id,
    expire_time: d.expire_time,
    ttl: d.ttl,
    snapshot: d.snapshot,
    network_name: d.network_name,
    config_name: d.config_name,
    device_status: d.device_status,
    status: d.status,
  };
}

async function listDevices(cookie) {
  let list = await UG.deviceList(cookie);
  if (String(list.code) === '200' && !(list.data?.list || []).length) {
    await new Promise((r) => setTimeout(r, 1000));
    list = await UG.deviceList(cookie);
  }
  return list;
}

async function apiTrial(req, res) {
  const body = await readJson(req);
  let cookie;
  try { cookie = parseCookie(body.cookie); } catch (e) {
    return send(res, 200, { ok: false, error: e.message });
  }
  const region = String(body.region || '🇸🇬 | Singapore');
  try {
    const data = await UG.buyTrial(cookie, { region });
    // After buying, poll device list briefly so UI can render immediately.
    let devices = [];
    for (let i = 0; i < 6; i++) {
      try {
        const list = await listDevices(cookie);
        if (String(list.code) === '200') {
          devices = (list.data?.list || []).map(mapDevice);
          if (devices.length) break;
        }
      } catch {}
      await new Promise((resolve) => setTimeout(resolve, 1500));
    }
    return send(res, 200, { ok: true, ...data, devices });
  } catch (e) {
    return send(res, 200, { ok: false, error: e.message });
  }
}

async function handleApi(req, res, url) {
  const p = url.pathname;
  if (p === '/api/health' && req.method === 'GET') return send(res, 200, { ok: true });

  if ((p === '/api/devices' || p === '/api/session') && req.method === 'POST') {
    const body = await readJson(req);
    let cookie;
    try { cookie = parseCookie(body.cookie); } catch (e) {
      return send(res, 200, { ok: true, devices: [], session: null, error: e.message });
    }

    // Listing only. /api/session without a service_id stays list-only too, so
    // opening the grid never burns a session on an arbitrary device.
    if (p === '/api/devices' || !body.service_id) {
      try {
        const list = await listDevices(cookie);
        if (String(list.code) !== '200') {
          return send(res, 200, { ok: true, devices: [], session: null, error: list.msg || `deviceList code=${list.code}` });
        }
        return send(res, 200, {
          ok: true,
          devices: (list.data?.list || []).map(mapDevice),
          session: null,
          error: null,
        });
      } catch (e) {
        return send(res, 200, { ok: true, devices: [], session: null, error: e.message });
      }
    }

    // A specific device was requested: acquire its own session on demand.
    try {
      const session = await withSessionLock(cookieKey(cookie), () => UG.getSession(cookie, body.service_id));
      return send(res, 200, { ok: true, devices: [], session: session.data, error: null });
    } catch (e) {
      return send(res, 200, { ok: true, devices: [], session: null, error: e.message });
    }
  }

  if (p === '/api/trial' && req.method === 'POST') return await apiTrial(req, res);

  if (p === '/api/share' && req.method === 'POST') {
    const body = await readJson(req);
    try {
      const cookie = parseCookie(body.cookie);
      if (!body.service_id) throw new Error('Thiếu service_id');
      const { token, expiresAt } = registerShare(cookie, body.service_id, body.device || {});
      return send(res, 200, { ok: true, token, expiresAt });
    } catch (e) {
      return send(res, 200, { ok: false, error: e.message });
    }
  }

  if (p === '/api/share/resolve' && req.method === 'POST') {
    const body = await readJson(req);
    pruneShares();
    const entry = shares.get(String(body.token || ''));
    if (!entry) return send(res, 200, { ok: false, error: 'Link không hợp lệ hoặc đã hết hạn.' });
    return send(res, 200, {
      ok: true,
      service_id: entry.serviceId,
      device: entry.device,
      expiresAt: entry.expiresAt,
    });
  }

  if (p === '/api/share/session' && req.method === 'POST') {
    const body = await readJson(req);
    pruneShares();
    const entry = shares.get(String(body.token || ''));
    if (!entry) return send(res, 200, { ok: false, error: 'Link không hợp lệ hoặc đã hết hạn.' });
    try {
      const session = await withSessionLock(cookieKey(entry.cookie), () => UG.getSession(entry.cookie, entry.serviceId));
      return send(res, 200, { ok: true, session: session.data, device: entry.device });
    } catch (e) {
      return send(res, 200, { ok: false, error: e.message });
    }
  }

  if (p === '/api/action' && req.method === 'POST') {
    const body = await readJson(req);
    const cookie = parseCookie(body.cookie);
    const action = body.action || 'device_apply';
    const result = action === 'replace'
      ? await UG.replaceDevice(cookie, body.service_id, body.reason)
      : await UG.actionDevice(cookie, body.service_id, action);
    return send(res, 200, { ok: true, result });
  }

  return send(res, 404, { error: 'Not found' });
}

async function serveStatic(res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel === '/' || rel === '') rel = '/index.html';
  const file = path.join(PUBLIC, path.normalize(rel).replace(/^(\.\.[/\\])+/, ''));
  if (!file.startsWith(PUBLIC)) return send(res, 403, { error: 'Forbidden' });
  try {
    const data = await fs.promises.readFile(file);
    send(res, 200, data, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
  } catch {
    send(res, 404, { error: 'Not found' });
  }
}

async function serveVendor(res, pathname) {
  const name = path.basename(pathname);
  if (!ALLOWED_VENDOR.has(name)) return send(res, 404, { error: 'Not found' });
  const local = path.join(PUBLIC, 'vendor', name);
  try {
    const data = await fs.promises.readFile(local);
    return send(res, 200, data, {
      'Content-Type': name.endsWith('.wasm') ? 'application/wasm' : 'application/javascript',
      'Cache-Control': 'public, max-age=86400',
    });
  } catch {}
  try {
    const r = await fetch(CDN + name);
    if (!r.ok) return send(res, 502, { error: `CDN ${r.status}` });
    const buf = Buffer.from(await r.arrayBuffer());
    await fs.promises.mkdir(path.join(PUBLIC, 'vendor'), { recursive: true });
    await fs.promises.writeFile(local, buf);
    return send(res, 200, buf, {
      'Content-Type': name.endsWith('.wasm') ? 'application/wasm' : 'application/javascript',
      'Cache-Control': 'public, max-age=86400',
    });
  } catch (e) {
    return send(res, 502, { error: e.message });
  }
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    if (url.pathname.startsWith('/vendor/')) return await serveVendor(res, url.pathname);
    if (url.pathname === '/ug' || url.pathname === '/ug/') return await serveStatic(res, '/ug.html');
    return await serveStatic(res, url.pathname);
  } catch (e) {
    console.error('[server]', e);
    return send(res, 500, { error: e.message });
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`UGPhone Remote Grid listening on http://0.0.0.0:${PORT}`);
});
