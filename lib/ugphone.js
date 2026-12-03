'use strict';

/**
 * UGPhone remote device client (Node.js)
 *
 * Implements the exact protocol used by meows.vn's /api/ugphone/proxy:
 *   - secret_pkey = RSA/PKCS1-v1.5 encrypt(random 32-char nonce, cookie public key)
 *   - sign        = md5(`${timestamp}${nonce}${loginId}${accessToken}`)
 *   - response code 2001 -> AES-CBC(key=SHA256(nonce), iv=first 16 bytes)
 *   - response code 2002 -> AES-GCM(key=SHA256(nonce), 12b iv + 16b tag)
 *
 * Remote control uses the Redfinger "bgs-sdk" WebSocket binary protocol:
 *   ws://<controlIp>:<controlPort>  (or wss://)
 *   handshake: [0x00, 0x01, len LE u32] + flatbuffer ShakeOnline
 *   commands:  [0x01, subType, len LE u32] + flatbuffer payload
 */

const crypto = require('crypto');
const WebSocket = require('ws');
const flatbuffers = require('flatbuffers');
const INPUT = { MSG_INPUT_STRING: 0, MSG_INPUT_KEYBOARD: 100, MSG_INPUT_TOUCH: 200 };

const ALPHANUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

function randomString(len = 32) {
  let s = '';
  for (let i = 0; i < len; i++) s += ALPHANUM[crypto.randomInt(ALPHANUM.length)];
  return s;
}

function normalizePublicKey(key) {
  key = String(key || '').trim().replace(/\\n/g, '\n');
  if (!key.includes('BEGIN')) {
    key = key.replace(/\s+/g, '');
    key = `-----BEGIN PUBLIC KEY-----\n${(key.match(/.{1,64}/g) || []).join('\n')}\n-----END PUBLIC KEY-----`;
  }
  return key;
}

function rsaEncrypt(publicKeyPem, text) {
  const key = normalizePublicKey(publicKeyPem);
  return crypto.publicEncrypt(
    { key, padding: crypto.constants.RSA_PKCS1_PADDING },
    Buffer.from(text, 'utf8'),
  ).toString('base64');
}

function signRequest(timestamp, nonce, loginId, accessToken) {
  return crypto.createHash('md5').update(`${timestamp}${nonce}${loginId}${accessToken}`).digest('hex');
}

function decryptCbc(base64, nonce) {
  const key = crypto.createHash('sha256').update(nonce).digest();
  const buf = Buffer.from(base64, 'base64');
  const iv = buf.subarray(0, 16);
  const ciphertext = buf.subarray(16);
  const decipher = crypto.createDecipheriv('aes-256-cbc', key, iv);
  const out = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return JSON.parse(out.toString('utf8'));
}

function decryptGcm(base64, nonce) {
  const key = crypto.createHash('sha256').update(nonce).digest();
  const raw = Buffer.from(base64, 'base64');
  const iv = raw.subarray(0, 12);
  const tag = raw.subarray(12, 28);
  const ciphertext = raw.subarray(28);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  const out = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return JSON.parse(out.toString('utf8'));
}

function maybeDecode(res, nonce) {
  if (res && res.code === 2001 && typeof res.data === 'string') {
    res = { ...res, code: 200, data: decryptCbc(res.data, nonce) };
  } else if (res && res.code === 2002 && typeof res.data === 'string') {
    res = { ...res, code: 200, data: decryptGcm(res.data, nonce) };
  }
  return res;
}

/**
 * Low-level proxy call. `cookie` is the parsed UGPhone cookie object.
 */
async function proxy(path, body, cookie, { encrypt = true, baseUrl = 'https://meows.vn', timeoutMs = 20000 } = {}) {
  let requestBody = body;
  let nonce = '';

  if (encrypt) {
    nonce = randomString(32);
    const timestamp = Math.floor(Date.now() / 1000);
    const publicKey = cookie['UGPHONE-PUBLICKEY'] || cookie.public_key || '';
    if (!publicKey) throw new Error('Thiếu UGPHONE-PUBLICKEY trong cookie');
    const loginId = cookie['UGPHONE-ID'] || cookie['login-id'] || '';
    const token = cookie['UGPHONE-Token'] || cookie['access-token'] || '';
    requestBody = {
      ...body,
      secret_pkey: rsaEncrypt(publicKey, nonce),
      timestamp,
      nonce,
      sign: signRequest(timestamp, nonce, loginId, token),
    };
  }

  const cookieHeader = Object.entries(cookie || {})
    .filter(([k]) => typeof cookie[k] === 'string' && !k.startsWith('UGPHONE-'))
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');

  const cjHeaders = {
    'access-token': cookie['UGPHONE-Token'] || cookie['access-token'] || '',
    'login-id': cookie['UGPHONE-ID'] || cookie['login-id'] || '',
    'update-date': cookie['UGPHONE-UPDATE-DATE'] || '1790215854040',
    'web-fingerprint': cookie.ugBrowserId
      ? Buffer.from(String(cookie.ugBrowserId)).toString('base64')
      : cookie['web-fingerprint'] || '',
    cookie: cookieHeader,
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response;
  try {
    response = await fetch(`${baseUrl}/api/ugphone/proxy`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path, body: requestBody, cjHeaders }),
      signal: controller.signal,
    });
  } catch (e) {
    if (e && e.name === 'AbortError') throw new Error(`UGPhone proxy quá thời gian chờ (${timeoutMs}ms)`);
    throw e;
  } finally {
    clearTimeout(timer);
  }

  let json;
  try { json = await response.json(); } catch { json = { error: `HTTP ${response.status}` }; }
  if (!response.ok && json.code == null) throw new Error(json.error || `proxy HTTP ${response.status}`);
  return encrypt ? maybeDecode(json, nonce) : json;
}

function cookieHeader(cookie) {
  return Object.entries(cookie || {})
    .filter(([k]) => typeof cookie[k] === 'string' && !k.startsWith('UGPHONE-'))
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

/**
 * Call the official UGPhone API directly (same-origin `/api/apiv1/...`).
 * Used for the trial purchase endpoints, which the meows proxy does not expose.
 */
async function direct(path, body, cookie, { method = 'POST', encrypt = false, timeoutMs = 20000 } = {}) {
  let requestBody = body;
  let nonce = '';

  if (encrypt) {
    nonce = randomString(32);
    const timestamp = Math.floor(Date.now() / 1000);
    const publicKey = cookie['UGPHONE-PUBLICKEY'] || cookie.public_key || '';
    if (!publicKey) throw new Error('Thiếu UGPHONE-PUBLICKEY trong cookie');
    const loginId = cookie['UGPHONE-ID'] || cookie['login-id'] || '';
    const token = cookie['UGPHONE-Token'] || cookie['access-token'] || '';
    requestBody = {
      ...body,
      secret_pkey: rsaEncrypt(publicKey, nonce),
      timestamp,
      nonce,
      sign: signRequest(timestamp, nonce, loginId, token),
    };
  }

  const headers = {
    'Content-Type': 'application/json;charset=UTF-8',
    accept: 'application/json',
    terminal: 'web',
    lang: cookie.lang || cookie.ugPhoneLang || 'en',
    'update-date': cookie['UGPHONE-UPDATE-DATE'] || '1796008475325',
    'web-fingerprint': cookie.ugBrowserId
      ? Buffer.from(String(cookie.ugBrowserId)).toString('base64')
      : cookie['web-fingerprint'] || '',
    'login-id': cookie['UGPHONE-ID'] || cookie['login-id'] || '',
    'access-token': cookie['UGPHONE-Token'] || cookie['access-token'] || '',
    cookie: cookieHeader(cookie),
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response;
  try {
    response = await fetch(`https://www.ugphone.com/api/apiv1/${path}`, {
      method,
      headers,
      body: method === 'GET' ? undefined : JSON.stringify(requestBody || {}),
      signal: controller.signal,
    });
  } catch (e) {
    if (e && e.name === 'AbortError') throw new Error(`UGPhone API quá thời gian chờ (${timeoutMs}ms)`);
    throw e;
  } finally {
    clearTimeout(timer);
  }

  let json;
  try { json = await response.json(); } catch { json = { error: `HTTP ${response.status}` }; }
  if (!response.ok && json.code == null) throw new Error(json.error || `UGPhone HTTP ${response.status}`);
  return encrypt ? maybeDecode(json, nonce) : json;
}

async function deviceList(cookie, options) {
  return proxy('device/deviceList', { limit: 100 }, cookie, options);
}

async function actionDevice(cookie, serviceId, actionType = 'device_apply', options) {
  return proxy('device/actionDevice', { action_type: actionType, service_id: serviceId }, cookie, options);
}

async function replaceDevice(cookie, serviceId, reason = '3kl5c04c-1nhd-z35e-0bsb-98aa9b13d09a', options) {
  return proxy('replace_device/oneKeyNewDevice', { reason: '', replace_reason: reason, service_id: serviceId }, cookie, { ...options, encrypt: false });
}

function normalizeRegion(value) {
  return String(value || '')
    .replace(/[^\p{L}\p{N} ]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/**
 * Buy the free 4-hour trial device with the account's free/new-user benefit.
 * Uses only UGPhone's official package endpoints and refuses to pay anything
 * that is not explicitly a zero-price `free` channel item.
 */
async function buyTrial(cookie, options = {}) {
  const region = options.region || 'Singapore';
  const wanted = normalizeRegion(region);

  const configsRes = await direct('info/configList2', null, cookie, { method: 'GET' });
  if (String(configsRes?.code) !== '200') {
    throw new Error(configsRes?.msg || `configList2 code=${configsRes?.code}`);
  }
  const configs = configsRes?.data?.list || [];

  let lastReason = '';
  for (const cfg of configs) {
    const configId = cfg?.android_version?.[0]?.config_id || cfg?.config_id;
    if (!configId) continue;

    let meal;
    try {
      meal = await direct('info/mealList', {
        config_id: configId,
        subscription: 0,
        version: '20260626',
      }, cookie, { encrypt: true });
    } catch (e) {
      lastReason = e.message;
      continue;
    }
    if (String(meal?.code) !== '200') {
      lastReason = meal?.msg || `mealList code=${meal?.code}`;
      continue;
    }

    // mealList nests networks under data[payMode].list, and `list` itself is
    // keyed by mode. Flatten every array we find so a free trial is caught
    // whichever tab UGPhone puts it on.
    const candidates = [];
    for (const [top, subscription] of [['not_subscription', 0], ['subscription', 1]]) {
      const list = meal?.data?.[top]?.list;
      if (!list || typeof list !== 'object') continue;
      for (const networks of Object.values(list)) {
        if (!Array.isArray(networks)) continue;
        for (const net of networks) {
          for (const item of net?.buy_time || []) {
            if (item?.show !== 1 || item?.sell_status === 0) continue;
            // A trial is only ever a zero-price or explicit `free` channel item.
            if (Number(item?.price) !== 0 && item?.pay_channel !== 'free') continue;
            candidates.push({ net, item, subscription });
          }
        }
      }
    }
    if (!candidates.length) continue;

    const matched = candidates.find(({ net }) => {
      const hay = normalizeRegion(`${net?.network_name || ''} ${net?.network_str || ''}`);
      return wanted && hay.includes(wanted);
    });
    const { net, item, subscription } = matched || candidates[0];

    const price = await direct('fee/queryResourcePrice', {
      order_type: 'newpay',
      period_time: item.period_time,
      unit: item.unit,
      resource_type: 'cloudphone',
      meal_id: item.meal_id != null ? item.meal_id : undefined,
      subscription,
      resource_param: {
        // UGPhone expects the literal tab name `subscription` here even for
        // non-subscription packages; `subscription` above picks the price.
        pay_mode: 'subscription',
        config_id: configId,
        network_id: net.network_id,
        count: 1,
      },
    }, cookie, { encrypt: true });

    if (String(price?.code) !== '200') {
      lastReason = price?.msg || `queryResourcePrice code=${price?.code}`;
      continue;
    }
    const amount = price?.data || {};
    if (!amount.amount_id) {
      lastReason = 'Không tạo được amount_id cho gói trial.';
      continue;
    }
    if (Number(amount.total_amount) !== 0 || Number(amount.total_amount_discount) !== 0) {
      throw new Error('Gói trial không còn miễn phí — đã hủy để tránh mất phí.');
    }

    const paid = await direct('fee/payment', {
      amount_id: amount.amount_id,
      pay_channel: 'free',
    }, cookie);
    if (String(paid?.code) !== '200') {
      throw new Error(paid?.msg || `payment code=${paid?.code}`);
    }

    return {
      success: true,
      order_id: paid?.data?.order_id || amount.order_id || '',
      network: net?.network_str || net?.network_name || '',
      config_name: cfg?.config_name || amount.config_name || '',
      region,
    };
  }

  throw new Error(lastReason || 'Tài khoản không có gói trial miễn phí khả dụng.');
}

function sessionCode(res) {
  return String(res?.data?.code ?? res?.code ?? '');
}

function sessionMessage(res) {
  return String(res?.data?.message || res?.data?.msg || res?.msg || '');
}

async function getSession(cookie, serviceId, options = {}) {
  const { retries = 3, retryDelay = 750 } = options;
  let sid = serviceId;

  // No explicit device: resolve the first available one once.
  if (!sid) {
    const list = await deviceList(cookie, options);
    sid = list?.data?.list?.[0]?.service_id || '';
    if (!sid) throw new Error('Tài khoản không có thiết bị nào.');
  }

  let res = await actionDevice(cookie, sid, 'device_apply', options);
  let code = sessionCode(res);
  let msg = sessionMessage(res);

  for (let i = 1; code === '700702' && i <= retries; i++) {
    await new Promise((r) => setTimeout(r, retryDelay));
    const list = await deviceList(cookie, options);
    const devices = list?.data?.list || [];
    // Keep targeting the same device. Only fall back to the first device when
    // the caller did not name one (single-device accounts, like meows.vn).
    const match = serviceId
      ? devices.find((d) => d.service_id === sid || d.device_id === serviceId)
      : devices[0];
    if (!match?.service_id) {
      throw new Error('Thiết bị không còn tồn tại hoặc đã bị đổi. Hãy tải lại danh sách.');
    }
    if (match.service_id !== sid) sid = match.service_id;
    res = await actionDevice(cookie, sid, 'device_apply', options);
    code = sessionCode(res);
    msg = sessionMessage(res);
  }

  if (code === '700710' || /khởi tạo|init/i.test(msg)) throw new Error('Thiết bị đang khởi tạo, vui lòng đợi.');
  if (code === '700715') throw new Error('Thiết bị đã hết hạn.');
  if (code && code !== '200') throw new Error(msg || `device_apply code=${code}`);

  const resultInfo = res?.data?.resultInfo || {};
  const web = resultInfo.webControlList?.[0]?.webControlInfoList?.[0];
  if (!web?.controlIp || !web?.controlPort) {
    const keys = Object.keys(resultInfo).join(',') || 'rỗng';
    throw new Error(`device_apply không trả về webControlList (resultInfo keys: ${keys}) — máy có thể offline, hãy thử kết nối lại.`);
  }

  return { ...res, data: { ...(res?.data || {}), service_id: sid } };
}

// ---------- Redfinger binary protocol ----------

const MSG_TYPE = { MSG_SHAKE: 0, MSG_CONTROL: 1, MSG_INPUT: 2, MSG_OUTPUT: 3 };
const SHAKE_TYPE = {
  MSG_SHAKE_ONLINE: 0,
  MSG_SHAKE_ONLINE_R: 1,
  MSG_SHAKE_OFFLINE: 2,
  MSG_SHAKE_OFFLINE_R: 3,
  MSG_SHAKE_KICK: 4,
};
const CONTROL_TYPE = {
  MSG_CONTROL_MTU_R: 0,
  MSG_CONTROL_DELAY: 1,
  MSG_CONTROL_DELAY_R: 2,
  MSG_CONTROL_AVFMT: 3,
  MSG_CONTROL_AVFMT_R: 4,
  MSG_CONTROL_AVTRANS: 5,
  MSG_CONTROL_AVTRANS_R: 6,
  MSG_CONTROL_KEY: 7,
  MSG_CONTROL_TOUCH: 8,
  MSG_CONTROL_INPUT_STRING: 9,
  MSG_CONTROL_RESOLUTIONLEVEL: 10,
  MSG_CONTROL_TRANSMSGSHAKE: 11,
  MSG_CONTROL_TRANSMSGENCODED: 12,
  MSG_CONTROL_TRANSPARENT_MSG: 13,
  MSG_CONTROL_APP: 14,
  MSG_CONTROL_APP_R: 15,
  MSG_CONTROL_DELAY_TEST: 16,
};

// Flatbuffer helper built on the real flatbuffers library.
// Tables here use sequential slots: 0=string/offset, 1..=int/bool.
class Fb {
  constructor() { this.b = new flatbuffers.Builder(0); this.strings = []; this.ints = []; this.bools = []; this.offsets = []; }
  addString(value) { return this.b.createString(String(value)); }
  addU8(value, slot = 0) { this.bools[slot] = !!value; return this; }
  addU16(value, slot = 0) { this.ints[slot] = value; return this; }
  addU32(value, slot = 0) { this.ints[slot] = value; return this; }
  addI32(value, slot = 0) { this.ints[slot] = value; return this; }
  addOffset(off, slot = 0) { this.offsets[slot] = off; return this; }
  finish(slotCount) {
    const slots = slotCount || Math.max(
      this.strings.length, this.ints.length, this.bools.length, this.offsets.length, 1,
    );
    this.b.startObject(slots);
    for (let i = 0; i < slots; i++) {
      if (this.strings[i] !== undefined) this.b.addOffset(i, this.strings[i]);
      else if (this.offsets[i] !== undefined) this.b.addOffset(i, this.offsets[i]);
      else if (this.bools[i] !== undefined) this.b.addBoolean(i, this.bools[i]);
      else if (this.ints[i] !== undefined) this.b.addInt32(i, this.ints[i]);
    }
    const root = this.b.endObject();
    this.b.finish(root);
    return Buffer.from(this.b.asUint8Array());
  }
}

// Exact ShakeOnline encoder (7 declared slots) - byte-for-byte compatible with bgs-sdk.js.
function encodeShakeOnline(userId, sessionId, padCode, appName) {
  const b = new flatbuffers.Builder(0);
  const id = b.createString(String(userId));
  const token = b.createString(String(sessionId));
  const server = b.createString(String(padCode));
  const app = b.createString(String(appName || ''));
  // startObject(7) + addField* directly, matching the SDK's CSProto.ShakeOnline
  b.startObject(7);
  b.addFieldOffset(0, id, 0);
  b.addFieldOffset(1, token, 0);
  b.addFieldOffset(2, server, 0);
  b.addFieldOffset(3, app, 0);
  b.addFieldInt32(4, 0, 0);
  b.addFieldInt32(5, 0, 0);
  b.addFieldInt32(6, 0, 0);
  const root = b.endObject();
  b.finish(root);
  return pack(MSG_TYPE.MSG_SHAKE, SHAKE_TYPE.MSG_SHAKE_ONLINE, Buffer.from(b.asUint8Array()));
}

// Vector-of-tables helper for touch points.
function fbTableVector(tables) {
  const b = new flatbuffers.Builder(0);
  const offs = tables.map((t) => {
    const buf = t.finish();
    b._align(4); // not public on all versions; fallback below
    return buf;
  });
  // flatbuffers-js has no direct "append raw table" API, so build manually with createString-free
  // approach: use the builder's offset table via addOffset of nested objects is not possible for
  // prebuilt buffers. Instead build the whole vector in one builder.
  return null;
}

function pack(type, subType, payload) {
  const head = Buffer.alloc(6);
  head.writeUInt8(type, 0);
  head.writeUInt8(subType, 1);
  head.writeUInt32LE(payload.length, 2);
  return Buffer.concat([head, payload]);
}

/**
 * Remote control session over the Redfinger WebSocket protocol.
 * `session` is the decrypted `data` returned by getSession().
 */
class RemoteDevice {
  constructor(session, options = {}) {
    const info = session?.resultInfo || session;
    const web = info.webControlList?.[0]?.webControlInfoList?.[0];
    if (!web?.controlIp || !web?.controlPort) throw new Error('Session không có webControlList/controlIp');
    const protocol = options.protocol || 'wss';
    this.url = `${protocol}://${web.controlIp}:${web.controlPort}`;
    this.padCode = session.padCode || info.padCode || '';
    this.sessionId = info.sessionId || '';
    this.userId = info.userId ?? -1;
    this.ws = null;
    this.listeners = new Set();
    this.debug = !!options.debug;
  }

  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  _emit(event, data) { for (const fn of this.listeners) { try { fn(event, data); } catch {} } }

  async connect(timeout = 15000) {
    this.ws = new WebSocket(this.url, { handshakeTimeout: timeout });
    this.ws.binaryType = 'nodebuffer';
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('WebSocket connect timeout')), timeout);
      this.ws.once('open', () => { clearTimeout(timer); resolve(); });
      this.ws.once('error', (e) => { clearTimeout(timer); reject(e); });
    });
    this.ws.on('message', (data) => this._onMessage(Buffer.from(data)));
    this.ws.on('close', () => this._emit('close'));
    this.ws.on('error', (e) => this._emit('error', e));

    // ShakeOnline: MSG_SHAKE / MSG_SHAKE_ONLINE (0)
    // fields: id=userId(string), token=sessionId, server=padCode, app=appName, type=0
    this.ws.send(encodeShakeOnline(this.userId, this.sessionId, this.padCode, this.appName));
    return this;
  }

  _onMessage(data) {
    if (data.length < 6) return;
    const type = data[0];
    const sub = data[1];
    const len = data.readUInt32LE(2);
    if (this.debug) console.log('[ugphone] recv', { type, sub, len });
    this._emit('message', { type, sub, data: data.subarray(6) });
  }

  send(type, subType, payload) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) throw new Error('WebSocket chưa kết nối');
    const packet = pack(type, subType, payload);
    if (this.debug) console.log('[ugphone] send', { type, subType, len: packet.length });
    this.ws.send(packet);
  }

  // Android key codes used by bgs-sdk: HOME=172, BACK=158, MENU=139
  pressKey(code) {
    this.keyDown(code);
    setTimeout(() => this.keyUp(code), 60);
  }

  keyDown(code) { this._sendKey(code, true); }
  keyUp(code) { this._sendKey(code, false); }

  _sendKey(code, isDown) {
    const b = new flatbuffers.Builder(0);
    b.startObject(2);
    b.addInt32(0, code);
    b.addInt8(1, isDown ? 1 : 0);
    const root = b.endObject();
    b.finish(root);
    this.send(MSG_TYPE.MSG_INPUT, INPUT.MSG_INPUT_KEYBOARD, Buffer.from(b.asUint8Array()));
  }

  /**
   * Touch event. points = [{x, y}] in device coordinates (e.g. 720x1280).
   * action: 0=down, 1=up, 2=move, 3=cancel
   */
  touch(action, points) {
    const b = new flatbuffers.Builder(0);
    const offs = [];
    for (const p of points) {
      b.startObject(3);
      b.addInt32(0, Math.round(p.x));
      b.addInt32(1, Math.round(p.y));
      b.addInt32(2, 0);
      offs.push(b.endObject());
    }
    b.startVector(4, offs.length, 4);
    for (let i = offs.length - 1; i >= 0; i--) b.addOffset(offs[i]);
    const vec = b.endVector();
    b.startObject(3);
    b.addInt32(0, points.length);
    b.addInt32(1, action);
    b.addOffset(2, vec);
    const root = b.endObject();
    b.finish(root);
    this.send(MSG_TYPE.MSG_INPUT, INPUT.MSG_INPUT_TOUCH, Buffer.from(b.asUint8Array()));
  }

  tap(x, y) {
    this.touch(0, [{ x, y }]);
    setTimeout(() => this.touch(1, [{ x, y }]), 80);
  }

  swipe(x1, y1, x2, y2, duration = 400, steps = 12) {
    const points = [];
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      points.push({ x: x1 + (x2 - x1) * t, y: y1 + (y2 - y1) * t });
    }
    this.touch(0, [points[0]]);
    points.slice(1).forEach((p, i) => {
      setTimeout(() => this.touch(2, [p]), (duration / steps) * (i + 1));
    });
    setTimeout(() => this.touch(1, [points[points.length - 1]]), duration + 60);
  }

  inputText(text) {
    // InputString table: str:string(slot0)
    const b = new flatbuffers.Builder(0);
    const str = b.createString(String(text));
    b.startObject(1);
    b.addOffset(0, str);
    const root = b.endObject();
    b.finish(root);
    this.send(MSG_TYPE.MSG_INPUT, INPUT.MSG_INPUT_STRING, Buffer.from(b.asUint8Array()));
  }

  close() { if (this.ws) { try { this.ws.close(); } catch {} this.ws = null; } }
}

module.exports = {
  proxy, direct, deviceList, actionDevice, replaceDevice, getSession, buyTrial,
  RemoteDevice,
  crypto, WebSocket,
  _internal: { rsaEncrypt, signRequest, decryptCbc, decryptGcm, maybeDecode, randomString, pack, Fb, MSG_TYPE, SHAKE_TYPE, CONTROL_TYPE },
};
