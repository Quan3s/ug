(() => {
  'use strict';

  const $ = (s) => document.querySelector(s);
  const LS_KEY = 'ugphone.cookies.v1';
  const grid = $('#grid');
  const empty = $('#empty');
  const statusEl = $('#status');
  const cookieList = $('#cookieList');

  let cookies = loadCookies();
  let editingId = null;
  const sessions = new Map();    // cookie id -> { devices, cookieName, cookie, error }
  const frames = new Map();      // service_id -> player record
  const sessionCache = new Map();// `${cookieId}|${service_id}` -> { session, at, promise }
  let autoTimer = null;

  // device_apply is expensive and account-scoped: only a couple at a time.
  const fetchQueue = [];
  let activeFetches = 0;
  const MAX_PARALLEL_FETCHES = 2;

  function loadCookies() {
    try {
      const raw = JSON.parse(localStorage.getItem(LS_KEY) || '[]');
      return Array.isArray(raw) ? raw : [];
    } catch { return []; }
  }
  function saveCookies() { localStorage.setItem(LS_KEY, JSON.stringify(cookies)); }
  function uid() { return 'd_' + Math.random().toString(36).slice(2, 10); }
  function esc(s) { return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
  function status(text) { statusEl.textContent = text; }
  function deviceKey(cookieId, sid) { return `${cookieId}|${sid}`; }
  function isOnline(d) { return d && d.status === 1 && d.device_status !== 'offline'; }

  function parseCookieInput(text) {
    const t = text.trim();
    if (!t) throw new Error('Chưa nhập cookie');
    if (t.startsWith('{')) {
      const obj = JSON.parse(t);
      if (!obj || typeof obj !== 'object') throw new Error('Cookie JSON không hợp lệ');
      return obj;
    }
    const obj = {};
    for (const part of t.split(';')) {
      const i = part.indexOf('=');
      if (i < 0) continue;
      const k = part.slice(0, i).trim();
      let v = part.slice(i + 1).trim();
      try { v = decodeURIComponent(v); } catch {}
      obj[k] = v;
    }
    if (!obj['UGPHONE-Token'] && !obj['access-token']) throw new Error('Thiếu UGPHONE-Token');
    return obj;
  }

  /* ---------------- cookie sidebar ---------------- */
  function renderCookieList() {
    $('#cookieCount').textContent = cookies.length;
    cookieList.innerHTML = cookies.map(c => {
      const obj = (() => { try { return typeof c.value === 'string' ? JSON.parse(c.value) : c.value; } catch { return {}; } })();
      const token = obj['UGPHONE-Token'] || obj['access-token'] || '';
      return `<div class="cookie-item ${c.active ? 'active' : ''}" data-id="${c.id}">
        <div class="row">
          <span class="name">${esc(c.name)}</span>
          <span>
            <button class="icon-btn" data-edit="${c.id}" title="Sửa">✎</button>
            <button class="icon-btn" data-del="${c.id}" title="Xóa">🗑</button>
          </span>
        </div>
        <div class="meta">${esc(token ? token.slice(0, 10) + '…' : 'cookie')} · ${esc(c.deviceCount ?? '?')} máy</div>
      </div>`;
    }).join('');
    cookieList.querySelectorAll('.cookie-item').forEach(el => {
      el.addEventListener('click', (e) => {
        if (e.target.closest('[data-edit]') || e.target.closest('[data-del]')) return;
        const c = cookies.find(x => x.id === el.dataset.id);
        if (!c) return;
        cookies.forEach(x => { x.active = x.id === c.id; });
        saveCookies(); renderCookieList(); renderGrid();
      });
    });
    cookieList.querySelectorAll('[data-edit]').forEach(b => b.addEventListener('click', (e) => {
      e.stopPropagation(); openModal(cookies.find(x => x.id === b.dataset.edit));
    }));
    cookieList.querySelectorAll('[data-del]').forEach(b => b.addEventListener('click', (e) => {
      e.stopPropagation();
      cookies = cookies.filter(x => x.id !== b.dataset.del);
      saveCookies(); renderCookieList(); renderGrid();
    }));
  }

  function openModal(cookie) {
    editingId = cookie?.id || null;
    $('#modalTitle').textContent = cookie ? 'Sửa cookie' : 'Thêm cookie';
    $('#cookieName').value = cookie?.name || '';
    $('#cookieValue').value = typeof cookie?.value === 'string' ? cookie.value : JSON.stringify(cookie?.value || {}, null, 2);
    $('#cookieError').textContent = '';
    $('#cookieModal').classList.remove('hidden');
    setTimeout(() => $('#cookieName').focus(), 50);
  }
  $('#addCookieBtn').addEventListener('click', () => openModal(null));
  document.querySelectorAll('[data-close]').forEach(b => b.addEventListener('click', () => $('#cookieModal').classList.add('hidden')));

  $('#saveCookieBtn').addEventListener('click', () => {
    try {
      const name = $('#cookieName').value.trim();
      const value = parseCookieInput($('#cookieValue').value);
      if (!name) throw new Error('Chưa nhập tên thiết bị');
      if (editingId) {
        const c = cookies.find(x => x.id === editingId);
        if (c) { c.name = name; c.value = value; }
      } else {
        cookies.push({ id: uid(), name, value, active: true });
        cookies.forEach(x => { if (x.id !== cookies[cookies.length - 1].id) x.active = false; });
      }
      saveCookies();
      $('#cookieModal').classList.add('hidden');
      renderCookieList();
      loadAll({ force: true });
    } catch (e) { $('#cookieError').textContent = e.message; }
  });

  /* ---------------- API ---------------- */
  async function api(path, body) {
    const r = await fetch(path, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok || data.ok === false) throw new Error(data.error || `HTTP ${r.status}`);
    return data;
  }

  function withFetchSlot(fn) {
    return new Promise((resolve, reject) => {
      fetchQueue.push({ fn, resolve, reject });
      pumpFetchQueue();
    });
  }
  function pumpFetchQueue() {
    while (activeFetches < MAX_PARALLEL_FETCHES && fetchQueue.length) {
      const job = fetchQueue.shift();
      activeFetches += 1;
      job.fn().then(job.resolve, job.reject).finally(() => {
        activeFetches -= 1;
        pumpFetchQueue();
      });
    }
  }

  async function loadCookieEntry(c) {
    status(`Đang tải ${c.name}…`);
    try {
      const res = await api('/api/devices', { cookie: c.value });
      c.deviceCount = res.devices?.length || 0;
      sessions.set(c.id, {
        devices: res.devices || [], cookieName: c.name, cookie: c.value,
        error: res.error || null,
      });
    } catch (e) {
      sessions.set(c.id, { devices: [], cookieName: c.name, cookie: c.value, error: e.message });
    }
    saveCookies();
  }

  async function loadAll({ force = true } = {}) {
    if (!cookies.length) { renderGrid(); status('Sẵn sàng'); return; }
    await Promise.all(cookies.map(loadCookieEntry));
    renderCookieList();
    if (force || !grid.querySelector('.card')) renderGrid();
    else syncCards();
    status('Đã tải xong');
  }

  $('#refreshBtn').addEventListener('click', () => loadAll({ force: true }));
  $('#autoRefresh').addEventListener('change', (e) => {
    if (autoTimer) clearInterval(autoTimer);
    // Do not tear down live streams every minute; just refresh badges/lists.
    if (e.target.checked) autoTimer = setInterval(() => loadAll({ force: false }), 60000);
  });

  /* ---------------- device grid ---------------- */
  function destroyFrames() {
    for (const rec of frames.values()) {
      try { rec.frame.contentWindow?.postMessage({ __ugctl: true, type: 'stop' }, '*'); } catch {}
    }
    frames.clear();
  }

  function renderGrid() {
    destroyFrames();
    const cards = [];
    for (const c of cookies) {
      const s = sessions.get(c.id);
      if (!s) continue;
      if (s.error) {
        cards.push(`<div class="card" data-cookie="${esc(c.id)}"><div class="card-head"><div><div class="card-title">${esc(c.name)}</div><div class="card-sub">Lỗi</div></div></div><div class="screen"><div class="placeholder"><div>⚠️</div><div>${esc(s.error)}</div></div></div></div>`);
        continue;
      }
      for (const d of s.devices) {
        cards.push(cardHtml(c, d));
      }
    }
    grid.innerHTML = cards.join('');
    empty.style.display = cards.length ? 'none' : 'block';
    grid.style.display = cards.length ? 'grid' : 'none';
    bindCards();
    applyFilter();
  }

  function cardHtml(cookie, device) {
    const id = device.service_id;
    const online = isOnline(device);
    const search = `${device.alias_name || ''} ${device.device_id || ''} ${cookie.name} ${device.config_name || ''}`;
    return `<div class="card" data-sid="${esc(id)}" data-cookie="${esc(cookie.id)}" data-search="${esc(search)}">
      <div class="card-head">
        <div style="min-width:0">
          <div class="card-title">${esc(device.alias_name || device.device_id)}</div>
          <div class="card-sub">${esc(cookie.name)} · ${esc(device.network_name || '')} · ${esc(device.device_id)}</div>
        </div>
        <span class="badge-status ${online ? '' : 'off'}">${online ? 'Online' : 'Offline'}</span>
      </div>
      <div class="screen" data-screen="${esc(id)}">
        <div class="placeholder"><div class="spinner"></div><div>Đang kết nối stream…</div></div>
      </div>
      <div class="card-ctrl">
        <button class="btn small" data-cmd="home">⌂ Home</button>
        <button class="btn small" data-cmd="back">← Back</button>
        <button class="btn small" data-cmd="menu">☰ Menu</button>
        <input class="text-input" placeholder="Gõ chữ…">
        <button class="btn small" data-cmd="text">Gửi</button>
      </div>
    </div>`;
  }

  function bindCards() {
    grid.querySelectorAll('.card[data-sid]').forEach(card => {
      const sid = card.dataset.sid;
      const cookieId = card.dataset.cookie;
      const c = cookies.find(x => x.id === cookieId);
      const s = sessions.get(cookieId);
      if (!c || !s) return;

      if (s.error) {
        showCardError(card, sid, c, s.error);
        return;
      }

      const device = s.devices.find(d => d.service_id === sid) || { service_id: sid };
      startPlayer(card, c, device);

      card.querySelectorAll('[data-cmd]').forEach(b => b.addEventListener('click', () => {
        const frame = frames.get(sid)?.frame;
        if (!frame) return;
        const cmd = b.dataset.cmd;
        const send = (data) => frame.contentWindow?.postMessage({ __ugctl: true, ...data }, '*');
        if (cmd === 'home') send({ type: 'key', code: 172 });
        else if (cmd === 'back') send({ type: 'key', code: 158 });
        else if (cmd === 'menu') send({ type: 'key', code: 139 });
        else if (cmd === 'text') {
          const input = card.querySelector('.text-input');
          if (input.value) { send({ type: 'text', text: input.value }); input.value = ''; }
        }
      }));
    });
  }

  function applyFilter() {
    const q = $('#search').value.trim().toLowerCase();
    let visible = 0;
    grid.querySelectorAll('.card').forEach(card => {
      const show = !q || (card.dataset.search || '').toLowerCase().includes(q);
      card.style.display = show ? '' : 'none';
      if (show) visible += 1;
    });
    if (grid.querySelector('.card')) {
      grid.style.display = visible ? 'grid' : 'none';
      empty.style.display = visible ? 'none' : 'block';
    }
  }
  $('#search').addEventListener('input', applyFilter);

  function syncCards() {
    grid.querySelectorAll('.card[data-sid]').forEach(card => {
      const s = sessions.get(card.dataset.cookie);
      const d = s?.devices?.find(x => x.service_id === card.dataset.sid);
      const badge = card.querySelector('.badge-status');
      if (!d || !badge) return;
      const online = isOnline(d);
      badge.classList.toggle('off', !online);
      badge.textContent = online ? 'Online' : 'Offline';
    });
  }

  function showCardError(card, sid, cookie, message) {
    const screen = card.querySelector('.screen');
    screen.innerHTML = `<div class="placeholder"><div>⚠️</div><div class="player-msg">${esc(message)}</div><button class="btn small" data-retry>Thử lại</button></div>`;
    screen.querySelector('[data-retry]')?.addEventListener('click', () => {
      sessionCache.delete(deviceKey(cookie.id, sid));
      frames.delete(sid);
      startPlayer(card, cookie, { service_id: sid });
    });
  }

  async function fetchSession(cookie, sid, { force = false } = {}) {
    const key = deviceKey(cookie.id, sid);
    const cached = sessionCache.get(key);
    const now = Date.now();
    if (!force && cached?.promise) return cached.promise;
    if (!force && cached?.session && now - cached.at < 10000) return cached.session;

    const promise = withFetchSlot(async () => {
      const res = await api('/api/session', { cookie: cookie.value, service_id: sid });
      if (!res.session) throw new Error(res.error || 'Không lấy được session');
      return res.session;
    }).then(session => {
      sessionCache.set(key, { session, at: Date.now() });
      return session;
    }).catch(e => {
      sessionCache.delete(key);
      throw e;
    });

    sessionCache.set(key, { promise });
    return promise;
  }

  function startPlayer(card, cookie, device) {
    const sid = device.service_id;
    const existing = frames.get(sid);
    if (existing?.frame?.isConnected && existing.cookieId === cookie.id) return;

    const screen = card.querySelector('.screen');
    screen.innerHTML = '<div class="player-overlay"><div class="spinner"></div><div class="player-msg">Đang cấp phiên…</div></div>';

    const frame = document.createElement('iframe');
    frame.className = 'player-frame';
    frame.dataset.frame = sid;
    frame.src = '/player.html';
    frame.title = `Player ${sid}`;
    frame.allow = 'autoplay; fullscreen';
    screen.appendChild(frame);

    const overlay = screen.querySelector('.player-overlay');
    const rec = {
      frame, card, sid, cookieId: cookie.id, cookie: cookie.value,
      loaded: false, delivered: false, session: null, connected: false,
      setOverlay(html) {
        if (!overlay) return;
        overlay.innerHTML = html || '';
        overlay.style.display = html ? 'flex' : 'none';
      },
    };
    frames.set(sid, rec);

    const deliver = () => {
      if (!rec.session || !rec.loaded || rec.delivered || !frame.isConnected) return;
      rec.delivered = true;
      frame.contentWindow?.postMessage({ __ugctl: true, type: 'start', session: rec.session }, '*');
      rec.setOverlay('<div class="spinner"></div><div class="player-msg">Đang kết nối stream…</div>');
    };

    frame.addEventListener('load', () => { rec.loaded = true; deliver(); });

    fetchSession(cookie, sid, { force: true }).then(session => {
      if (!frame.isConnected) return;
      rec.session = session;
      deliver();
    }).catch(e => {
      if (!frame.isConnected) return;
      rec.setOverlay(`<div>⚠️</div><div class="player-msg">${esc(e.message)}</div><button class="btn small" data-retry>Thử lại</button>`);
      overlay?.querySelector('[data-retry]')?.addEventListener('click', () => {
        sessionCache.delete(deviceKey(cookie.id, sid));
        frames.delete(sid);
        startPlayer(card, cookie, device);
      });
    });
  }

  function playerRecordFor(source) {
    for (const rec of frames.values()) {
      if (rec.frame.contentWindow === source) return rec;
    }
    return null;
  }

  /* messages from player iframes */
  window.addEventListener('message', (e) => {
    const d = e.data;
    if (!d || d.__ugplayer !== true) return;
    const rec = playerRecordFor(e.source);
    if (!rec) return;

    if (d.type === 'open') {
      rec.connected = true;
      rec.setOverlay('');
    } else if (d.type === 'fail') {
      const message = d.data?.message || `Kết nối thất bại (code=${d.data?.code ?? '?'})`;
      status('Player: ' + message);
      if (!rec.connected) {
        rec.setOverlay(`<div>⚠️</div><div class="player-msg">${esc(message)}</div><button class="btn small" data-retry>Thử lại</button>`);
        rec.card.querySelector('.player-overlay [data-retry]')?.addEventListener('click', () => {
          sessionCache.delete(deviceKey(rec.cookieId, rec.sid));
          frames.delete(rec.sid);
          startPlayer(rec.card, cookies.find(c => c.id === rec.cookieId), { service_id: rec.sid });
        });
      }
    } else if (d.type === 'error') {
      const code = d.data?.code;
      status('Player: lỗi ' + (code ?? ''));
      if (!rec.connected && (Number(code) === 2001 || Number(code) === 2002)) {
        rec.setOverlay(`<div>⚠️</div><div class="player-msg">Mất kết nối (code=${code})</div><button class="btn small" data-retry>Thử lại</button>`);
        rec.card.querySelector('.player-overlay [data-retry]')?.addEventListener('click', () => {
          sessionCache.delete(deviceKey(rec.cookieId, rec.sid));
          frames.delete(rec.sid);
          startPlayer(rec.card, cookies.find(c => c.id === rec.cookieId), { service_id: rec.sid });
        });
      }
    } else if (d.type === 'reconnect') {
      if (d.data?.state === 'start') status('Đang kết nối lại…');
    }
  });

  /* ---------------- init ---------------- */
  renderCookieList();
  loadAll({ force: true });
})();
