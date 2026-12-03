(() => {
  'use strict';

  const $ = (s) => document.querySelector(s);
  const LS_KEY = 'ugphone.cookies.v1';
  const grid = $('#grid');
  const empty = $('#empty');
  const statusEl = $('#status');
  const cookieList = $('#cookieList');

  let cookies = loadCookies();
  let activeCookieId = null;
  let editingId = null;
  let autoRefreshTimer = null;
  let autoTrial = false;
  let trialRunning = false;
  const trialTried = new Set(); // tránh mua lặp trong cùng phiên
  const TRIAL_COOLDOWN = 10 * 60 * 1000; // trial có thể đang khởi tạo, không mua lại sớm
  let streamAll = false;
  let toastTimer = null;

  const sessions = new Map();     // cookieId -> { devices, cookieName, cookie, error }
  const cardMeta = new Map();     // deviceKey -> meta
  const frames = new Map();       // deviceKey -> player record
  const liveKeys = new Set();     // deviceKey -> stream requested
  const sessionCache = new Map(); // deviceKey -> { session, at, promise }
  const shareCache = new Map();   // deviceKey -> { token, expiresAt, promise }
  const ttlState = new Map();     // deviceKey -> { ttl, at }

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
  function esc(s) {
    return String(s ?? '').replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));
  }
  function key(cookieId, sid) { return `${cookieId}|${sid}`; }
  function isOnline(d) { return d && String(d.status) === '1' && d.device_status !== 'offline'; }
  function status(text, kind = '') {
    statusEl.innerHTML = `<i></i> ${esc(text)}`;
    statusEl.className = 'status' + (kind ? ' ' + kind : '');
  }
  function toast(text) {
    const el = $('#toast');
    el.textContent = text;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 3200);
  }

  function parseCookieInput(text) {
    const t = String(text || '').trim();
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

  /* ---------------- API ---------------- */
  async function api(path, body) {
    const r = await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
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
    status(`Đang tải ${c.name}…`, 'busy');
    try {
      const res = await withFetchSlot(() => api('/api/devices', { cookie: c.value }));
      c.deviceCount = (res.devices || []).length;
      sessions.set(c.id, {
        devices: res.devices || [], cookieName: c.name, cookie: c.value, error: res.error || null,
      });
      for (const d of (res.devices || [])) {
        ttlState.set(key(c.id, d.service_id), { ttl: remainingOf(d), at: Date.now() });
      }
    } catch (e) {
      sessions.set(c.id, { devices: [], cookieName: c.name, cookie: c.value, error: e.message });
      c.deviceCount = 0;
    }
    saveCookies();
  }

  async function loadAll({ force = false } = {}) {
    if (!cookies.length) {
      renderCookieList(); renderGrid(); updateStats(); status('Sẵn sàng'); return;
    }
    const signature = () => cookies.map((c) => {
      const s = sessions.get(c.id);
      if (!s) return '-';
      return `${s.error ? 'E' : 'O'}:${(s.devices || []).map((d) => d.service_id).join('+')}`;
    }).join('|');
    const before = signature();
    await Promise.all(cookies.map(loadCookieEntry));
    const after = signature();
    renderCookieList();
    if (force || before !== after || !grid.querySelector('.device-card')) renderGrid();
    else syncCards();
    updateStats();
    status('Đã cập nhật');
  }

  /* ---------------- cookie sidebar ---------------- */
  function renderCookieList() {
    $('#cookieCount').textContent = cookies.length;
    const all = `<div class="cookie-item ${activeCookieId ? '' : 'active'}" data-all>
      <div class="row"><span class="name">🌐 Tất cả tài khoản</span></div>
      <div class="meta">${cookies.reduce((n, c) => n + (c.deviceCount || 0), 0)} máy trong lưới</div>
    </div>`;
    cookieList.innerHTML = all + cookies.map((c) => {
      const obj = (() => { try { return typeof c.value === 'string' ? JSON.parse(c.value) : c.value; } catch { return {}; } })();
      const token = obj['UGPHONE-Token'] || obj['access-token'] || '';
      const s = sessions.get(c.id);
      const online = (s?.devices || []).filter(isOnline).length;
      return `<div class="cookie-item ${activeCookieId === c.id ? 'active' : ''}" data-id="${esc(c.id)}">
        <div class="row">
          <span class="name">${esc(c.name)}</span>
          <span>
            <button class="icon-btn" data-edit="${esc(c.id)}" title="Sửa">✎</button>
            <button class="icon-btn" data-del="${esc(c.id)}" title="Xóa">🗑</button>
          </span>
        </div>
        <div class="meta"><span class="mini-dot"></span>${online}/${c.deviceCount ?? s?.devices?.length ?? 0} online · ${esc(token ? token.slice(0, 8) + '…' : 'cookie')}</div>
      </div>`;
    }).join('');

    cookieList.querySelector('[data-all]')?.addEventListener('click', () => {
      activeCookieId = null; renderCookieList(); renderGrid();
    });
    cookieList.querySelectorAll('.cookie-item[data-id]').forEach((el) => {
      el.addEventListener('click', (e) => {
        if (e.target.closest('[data-edit]') || e.target.closest('[data-del]')) return;
        activeCookieId = activeCookieId === el.dataset.id ? null : el.dataset.id;
        renderCookieList(); renderGrid();
      });
    });
    cookieList.querySelectorAll('[data-edit]').forEach((b) => b.addEventListener('click', (e) => {
      e.stopPropagation(); openModal(cookies.find((x) => x.id === b.dataset.edit));
    }));
    cookieList.querySelectorAll('[data-del]').forEach((b) => b.addEventListener('click', (e) => {
      e.stopPropagation();
      const id = b.dataset.del;
      for (const [k, meta] of cardMeta) if (meta.cookieId === id) stopPlayer(k);
      cookies = cookies.filter((x) => x.id !== id);
      sessions.delete(id); saveCookies(); renderCookieList(); renderGrid(); updateStats();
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
  ['#addCookieBtn', '#sideAddBtn', '#emptyAddBtn'].forEach((sel) => $(sel)?.addEventListener('click', () => openModal(null)));
  document.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', () => $('#cookieModal').classList.add('hidden')));
  $('#saveCookieBtn').addEventListener('click', () => {
    try {
      const name = $('#cookieName').value.trim();
      const value = parseCookieInput($('#cookieValue').value);
      if (!name) throw new Error('Chưa nhập tên tài khoản');
      if (editingId) {
        const c = cookies.find((x) => x.id === editingId);
        if (c) { c.name = name; c.value = value; }
      } else {
        cookies.push({ id: uid(), name, value, active: true });
      }
      saveCookies();
      $('#cookieModal').classList.add('hidden');
      renderCookieList();
      loadAll({ force: true });
    } catch (e) { $('#cookieError').textContent = e.message; }
  });

  /* ---------------- grid ---------------- */
  function remainingOf(d) {
    if (d && Number.isFinite(Number(d.ttl)) && Number(d.ttl) > 0) return Number(d.ttl);
    if (d?.expire_time) {
      const ms = Date.parse(String(d.expire_time).replace(' ', 'T'));
      if (Number.isFinite(ms)) return Math.max(0, ms - Date.now());
    }
    return 0;
  }
  function formatRemaining(ms) {
    if (!ms || ms <= 0) return 'Hết hạn';
    const total = Math.floor(ms / 1000);
    const d = Math.floor(total / 86400);
    const h = Math.floor((total % 86400) / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    if (d) return `${d}n ${h}g`;
    if (h) return `${h}g ${m}p`;
    if (m) return `${m}p ${s}g`;
    return `${s}s`;
  }
  function remainingClass(ms) {
    if (!ms || ms <= 0) return 'crit';
    if (ms < 10 * 60 * 1000) return 'crit';
    if (ms < 60 * 60 * 1000) return 'low';
    return '';
  }
  function snapshotUrl(d) {
    if (!d?.snapshot) return '';
    const sep = d.snapshot.includes('?') ? '&' : '?';
    return `${d.snapshot}${sep}_=${Date.now()}`;
  }
  function publicDevice(d) {
    return {
      service_id: d.service_id, alias_name: d.alias_name, device_id: d.device_id,
      expire_time: d.expire_time, ttl: d.ttl, snapshot: d.snapshot,
      network_name: d.network_name, config_name: d.config_name,
      device_status: d.device_status, status: d.status, icon: d.icon,
    };
  }

  function destroyFrames() {
    for (const [k, rec] of frames) {
      try { rec.frame.contentWindow?.postMessage({ __ugctl: true, type: 'stop' }, '*'); } catch {}
      rec.frame.remove();
      frames.delete(k);
    }
  }

  function renderGrid() {
    destroyFrames();
    cardMeta.clear();
    const cards = [];
    for (const c of cookies) {
      if (activeCookieId && c.id !== activeCookieId) continue;
      const s = sessions.get(c.id);
      if (!s) continue;
      if (s.error) {
        cards.push(`<article class="device-card" data-cookie="${esc(c.id)}">
          <div class="card-head"><div class="device-id"><div class="device-avatar">!</div><div><h3>${esc(c.name)}</h3><p>${esc(s.error)}</p></div></div><span class="status-pill off">Lỗi</span></div>
          <div class="card-foot"><div class="foot-meta"><div class="label">Tài khoản</div><div class="value">${esc(c.name)}</div></div><button class="btn small" data-fix-cookie>Sửa cookie</button></div>
        </article>`);
        continue;
      }
      for (const d of s.devices) cards.push(deviceCardHtml(c, d));
    }
    grid.innerHTML = cards.join('');
    empty.style.display = cards.length ? 'none' : 'block';
    grid.style.display = cards.length ? 'grid' : 'none';
    bindCards();
    applyFilter();
    tickRemaining();
  }

  function deviceCardHtml(cookie, d) {
    const k = key(cookie.id, d.service_id);
    const online = isOnline(d);
    const ms = remainingOf(d);
    const search = [d.alias_name, d.device_id, cookie.name, d.config_name, d.network_name].join(' ');
    return `<article class="device-card ${liveKeys.has(k) ? 'live' : ''}" data-key="${esc(k)}" data-sid="${esc(d.service_id)}" data-cookie="${esc(cookie.id)}" data-search="${esc(search)}">
      <div class="card-head">
        <div class="device-id">
          <div class="device-avatar">📱</div>
          <div><h3>${esc(d.alias_name || d.device_id)}</h3><p>${esc(cookie.name)} · ${esc(d.device_id)}</p></div>
        </div>
        <span class="status-pill ${online ? '' : 'off'}">${online ? 'Online' : 'Offline'}</span>
      </div>
      <div class="card-screen" data-screen>
        <img class="snapshot" src="${esc(snapshotUrl(d))}" alt="Ảnh màn hình ${esc(d.alias_name || '')}" loading="lazy">
        <div class="screen-shimmer"></div>
        <div class="screen-top">
          <span class="time-pill ${remainingClass(ms)}" data-time>${formatRemaining(ms)}</span>
          <span class="live-pill"><i></i> LIVE</span>
        </div>
        <div class="screen-caption">Bấm để stream · ${esc(d.config_name || 'Cloudphone')}</div>
        <div class="player-overlay hidden" data-overlay></div>
        <div class="screen-actions">
          <button class="screen-btn" data-full title="Mở fullscreen">⛶</button>
          <button class="screen-btn" data-live title="Stream tại đây">▶</button>
        </div>
      </div>
      <div class="card-foot">
        <div class="foot-meta">
          <div class="label">Thời gian còn lại</div>
          <div class="value foot-time ${remainingClass(ms)}" data-foot-time>${formatRemaining(ms)}</div>
        </div>
        <div class="foot-actions"><button class="btn small" data-live-label>${liveKeys.has(k) ? '⏹ Tắt' : '▶ Stream'}</button></div>
      </div>
    </article>`;
  }

  function bindCards() {
    grid.querySelectorAll('.device-card[data-key]').forEach((card) => {
      const k = card.dataset.key;
      const cookieId = card.dataset.cookie;
      const sid = card.dataset.sid;
      const c = cookies.find((x) => x.id === cookieId);
      const s = sessions.get(cookieId);
      const d = s?.devices?.find((x) => x.service_id === sid);
      if (!c || !d) return;
      const meta = { key: k, sid, cookieId, cookie: c.value, cookieName: c.name, device: d, card };
      cardMeta.set(k, meta);

      const screen = card.querySelector('[data-screen]');
      const img = card.querySelector('.snapshot');
      const shimmer = card.querySelector('.screen-shimmer');
      if (img) {
        img.addEventListener('load', () => shimmer?.remove());
        img.addEventListener('error', () => {
          shimmer?.remove();
          img.style.display = 'none';
          if (screen.querySelector('.snap-error')) return;
          const ph = document.createElement('div');
          ph.className = 'screen-caption snap-error';
          ph.style.cssText = 'left:50%;top:50%;bottom:auto;transform:translate(-50%,-50%);white-space:nowrap';
          ph.textContent = 'Không tải được ảnh màn hình';
          screen.appendChild(ph);
        });
      }

      screen.addEventListener('click', (e) => {
        if (e.target.closest('button') || e.target.closest('.player-overlay')) return;
        if (!frames.has(k)) openFullscreen(meta);
      });
      card.querySelector('[data-full]')?.addEventListener('click', (e) => { e.stopPropagation(); openFullscreen(meta); });
      card.querySelectorAll('[data-live]').forEach((b) => b.addEventListener('click', (e) => { e.stopPropagation(); toggleLive(meta); }));
      card.querySelector('[data-live-label]')?.addEventListener('click', (e) => { e.stopPropagation(); toggleLive(meta); });
      card.querySelector('[data-fix-cookie]')?.addEventListener('click', () => openModal(c));

      if (liveKeys.has(k)) startPlayer(card, c, d);
    });
  }

  function applyFilter() {
    const q = $('#search').value.trim().toLowerCase();
    const onlineOnly = $('#onlineOnly').checked;
    let visible = grid.querySelectorAll('.device-card:not([data-key])').length;
    grid.querySelectorAll('.device-card[data-key]').forEach((card) => {
      const d = sessions.get(card.dataset.cookie)?.devices?.find((x) => x.service_id === card.dataset.sid);
      const show = (!q || (card.dataset.search || '').toLowerCase().includes(q)) && (!onlineOnly || isOnline(d));
      card.style.display = show ? '' : 'none';
      if (show) visible += 1;
    });
    if (grid.querySelector('.device-card')) {
      grid.style.display = visible ? 'grid' : 'none';
      empty.style.display = visible ? 'none' : 'block';
    }
  }
  $('#search').addEventListener('input', applyFilter);
  $('#onlineOnly').addEventListener('change', applyFilter);

  function syncCards() {
    grid.querySelectorAll('.device-card[data-key]').forEach((card) => {
      const k = card.dataset.key;
      const d = sessions.get(card.dataset.cookie)?.devices?.find((x) => x.service_id === card.dataset.sid);
      if (!d) return;
      const badge = card.querySelector('.status-pill');
      if (badge) {
        const online = isOnline(d);
        badge.classList.toggle('off', !online);
        badge.textContent = online ? 'Online' : 'Offline';
      }
      const img = card.querySelector('.snapshot');
      if (img && !frames.has(k)) paintSnapshot(card, img, d);
      ttlState.set(k, { ttl: remainingOf(d), at: Date.now() });
    });
    tickRemaining();
  }

  function updateStats() {
    const devices = [...sessions.values()].flatMap((s) => s.devices || []);
    const online = devices.filter(isOnline).length;
    const soon = devices.filter((d) => {
      const ms = remainingOf(d);
      return ms > 0 && ms < 60 * 60 * 1000;
    }).length;
    const accounts = cookies.length;
    $('#sideStats').innerHTML = `
      <div class="stat-box"><b>${devices.length}</b><span>Máy ảo</span></div>
      <div class="stat-box"><b>${online}</b><span>Online</span></div>
      <div class="stat-box"><b>${accounts}</b><span>Tài khoản</span></div>
      <div class="stat-box"><b>${soon}</b><span>Sắp hết hạn</span></div>`;
    $('#heroStats').innerHTML = `
      <div class="hero-chip"><b>${devices.length}</b><span>Thiết bị</span></div>
      <div class="hero-chip"><b>${online}</b><span>Đang chạy</span></div>
      <div class="hero-chip"><b>${frames.size}</b><span>Stream</span></div>`;
  }

  function tickRemaining() {
    const now = Date.now();
    grid.querySelectorAll('.device-card[data-key]').forEach((card) => {
      const k = card.dataset.key;
      const st = ttlState.get(k);
      if (!st) return;
      const ms = st.ttl > 0 ? Math.max(0, st.ttl - (now - st.at)) : 0;
      const text = formatRemaining(ms);
      const cls = remainingClass(ms);
      for (const el of card.querySelectorAll('[data-time],[data-foot-time]')) {
        if (el.textContent !== text) el.textContent = text;
        el.classList.remove('low', 'crit');
        if (cls) el.classList.add(cls);
      }
    });
  }
  // Snapshots are polled, so an image that failed once must be able to come
  // back when the device recovers. Keep the recovery path in one place.
  function paintSnapshot(card, img, d) {
    if (!img || !d) return;
    img.style.display = '';
    card.querySelector('.snap-error')?.remove();
    img.src = snapshotUrl(d);
  }
  function refreshSnapshots() {
    grid.querySelectorAll('.device-card[data-key]').forEach((card) => {
      const k = card.dataset.key;
      const d = sessions.get(card.dataset.cookie)?.devices?.find((x) => x.service_id === card.dataset.sid);
      const img = card.querySelector('.snapshot');
      if (!d || !img || frames.has(k)) return;
      img.classList.add('fade');
      img.onload = () => { img.classList.remove('fade'); img.style.display = ''; card.querySelector('.snap-error')?.remove(); };
      paintSnapshot(card, img, d);
    });
  }
  setInterval(tickRemaining, 1000);
  setInterval(refreshSnapshots, 15000);

  /* ---------------- fullscreen share links ---------------- */
  async function shareFor(meta) {
    const cached = shareCache.get(meta.key);
    if (cached?.token && cached.expiresAt > Date.now()) return cached;
    if (cached?.promise) return cached.promise;
    const promise = api('/api/share', {
      cookie: meta.cookie, service_id: meta.sid, device: publicDevice(meta.device),
    }).then((res) => {
      if (!res.ok || !res.token) throw new Error(res.error || 'Không tạo được link');
      const out = { token: res.token, expiresAt: res.expiresAt || Date.now() + 12 * 3600e3 };
      shareCache.set(meta.key, out);
      return out;
    }).catch((e) => { shareCache.delete(meta.key); throw e; });
    shareCache.set(meta.key, { promise });
    return promise;
  }

  function openFullscreen(meta) {
    const win = window.open('', '_blank');
    if (!win) { toast('Trình duyệt chặn popup — cho phép popup để mở fullscreen.'); return; }
    try {
      win.document.write('<!doctype html><meta charset="utf-8"><title>UGPhone</title><body style="margin:0;background:#05070d;color:#94a3b8;font:13px system-ui;display:grid;place-items:center;height:100vh">Đang chuẩn bị stream…</body>');
      win.document.close();
    } catch {}
    shareFor(meta).then(({ token }) => {
      try { win.opener = null; } catch {}
      win.location.replace(`/ug?token=${encodeURIComponent(token)}`);
    }).catch((e) => {
      try { win.document.body.textContent = e.message; } catch {}
      toast(e.message);
    });
  }

  /* ---------------- inline player ---------------- */
  function fetchSession(cookie, sid, { force = false } = {}) {
    const k = key(cookie.id, sid);
    const cached = sessionCache.get(k);
    const now = Date.now();
    if (!force && cached?.promise) return cached.promise;
    if (!force && cached?.session && now - cached.at < 10000) return cached.session;
    const promise = withFetchSlot(async () => {
      const res = await api('/api/session', { cookie: cookie.value, service_id: sid });
      if (!res.session) throw new Error(res.error || 'Không lấy được session');
      return res.session;
    }).then((session) => {
      sessionCache.set(k, { session, at: Date.now() });
      return session;
    }).catch((e) => { sessionCache.delete(k); throw e; });
    sessionCache.set(k, { promise });
    return promise;
  }

  function startPlayer(card, cookie, device) {
    const sid = device.service_id;
    const k = key(cookie.id, sid);
    const existing = frames.get(k);
    if (existing?.frame?.isConnected) return;

    const screen = card.querySelector('[data-screen]');
    if (!screen) return;
    const overlay = screen.querySelector('[data-overlay]');
    card.classList.add('live');
    overlay.className = 'player-overlay';
    overlay.innerHTML = '<div class="spinner"></div><div class="player-msg">Đang cấp phiên…</div>';

    const frame = document.createElement('iframe');
    frame.className = 'player-frame';
    frame.src = '/player.html';
    frame.title = `Player ${sid}`;
    frame.allow = 'autoplay; fullscreen';
    screen.appendChild(frame);

    const rec = { frame, card, sid, cookieId: cookie.id, cookie: cookie.value, key: k, loaded: false, delivered: false, connected: false };
    frames.set(k, rec);
    updateStats();

    const setOverlay = (html) => {
      overlay.className = html ? 'player-overlay' : 'player-overlay hidden';
      overlay.innerHTML = html || '';
    };
    const retry = () => {
      sessionCache.delete(k);
      stopPlayer(k);
      liveKeys.add(k);
      startPlayer(card, cookie, device);
    };

    const deliver = () => {
      if (!rec.session || !rec.loaded || rec.delivered || !frame.isConnected) return;
      rec.delivered = true;
      frame.contentWindow?.postMessage({ __ugctl: true, type: 'start', session: rec.session }, '*');
      setOverlay('<div class="spinner"></div><div class="player-msg">Đang kết nối stream…</div>');
    };
    frame.addEventListener('load', () => { rec.loaded = true; deliver(); });

    fetchSession(cookie, sid, { force: true }).then((session) => {
      if (!frame.isConnected) return;
      rec.session = session;
      deliver();
    }).catch((e) => {
      if (!frame.isConnected) return;
      setOverlay(`<div>⚠️</div><div class="player-msg">${esc(e.message)}</div><button class="btn small" data-retry>Thử lại</button>`);
      overlay.querySelector('[data-retry]')?.addEventListener('click', retry);
    });
  }

  function stopPlayer(k) {
    const rec = frames.get(k);
    if (!rec) { liveKeys.delete(k); return; }
    try { rec.frame.contentWindow?.postMessage({ __ugctl: true, type: 'stop' }, '*'); } catch {}
    rec.frame.remove();
    frames.delete(k);
    liveKeys.delete(k);
    rec.card.classList.remove('live');
    const overlay = rec.card.querySelector('[data-overlay]');
    if (overlay) overlay.className = 'player-overlay hidden';
    const label = rec.card.querySelector('[data-live-label]');
    if (label) label.textContent = '▶ Stream';
    const img = rec.card.querySelector('.snapshot');
    if (img && rec.key) {
      const d = sessions.get(rec.cookieId)?.devices?.find((x) => x.service_id === rec.sid);
      img.style.display = '';
      rec.card.querySelector('.snap-error')?.remove();
      if (d) img.src = snapshotUrl(d);
    }
    updateStats();
  }

  function toggleLive(meta) {
    if (frames.has(meta.key)) stopPlayer(meta.key);
    else {
      liveKeys.add(meta.key);
      const c = cookies.find((x) => x.id === meta.cookieId);
      startPlayer(meta.card, c, meta.device);
      const label = meta.card.querySelector('[data-live-label]');
      if (label) label.textContent = '⏹ Tắt';
    }
  }

  $('#streamAllBtn').addEventListener('click', () => {
    streamAll = !streamAll;
    const btn = $('#streamAllBtn');
    btn.classList.toggle('on', streamAll);
    btn.textContent = streamAll ? '⏹ Tắt stream tất cả' : '▶ Stream tất cả';
    if (!streamAll) {
      for (const k of [...frames.keys()]) stopPlayer(k);
      toast('Đã tắt tất cả stream.');
      return;
    }
    let started = 0;
    for (const [k, meta] of cardMeta) {
      if (!isOnline(meta.device)) continue;
      liveKeys.add(k);
      const c = cookies.find((x) => x.id === meta.cookieId);
      startPlayer(meta.card, c, meta.device);
      const label = meta.card.querySelector('[data-live-label]');
      if (label) label.textContent = '⏹ Tắt';
      started += 1;
    }
    status(`Đang stream ${started} máy…`, started ? 'busy' : 'error');
    toast(started ? `Đang bật ${started} stream cùng lúc.` : 'Không có máy online để stream.');
  });

  function playerRecordFor(source) {
    for (const rec of frames.values()) if (rec.frame.contentWindow === source) return rec;
    return null;
  }

  window.addEventListener('message', (e) => {
    const d = e.data;
    if (!d || d.__ugplayer !== true) return;
    const rec = playerRecordFor(e.source);
    if (!rec) return;
    const card = rec.card;
    const overlay = card.querySelector('[data-overlay]');
    const setOverlay = (html) => {
      overlay.className = html ? 'player-overlay' : 'player-overlay hidden';
      overlay.innerHTML = html || '';
    };
    if (d.type === 'open' || d.type === 'frame') {
      rec.connected = true;
      setOverlay('');
      updateStats();
    } else if (d.type === 'fail') {
      const message = d.data?.message || `Kết nối thất bại (code=${d.data?.code ?? '?'})`;
      status('Player: ' + message, 'error');
      if (!rec.connected) {
        setOverlay(`<div>⚠️</div><div class="player-msg">${esc(message)}</div><button class="btn small" data-retry>Thử lại</button>`);
        overlay.querySelector('[data-retry]')?.addEventListener('click', () => {
          sessionCache.delete(rec.key); stopPlayer(rec.key); liveKeys.add(rec.key);
          const c = cookies.find((x) => x.id === rec.cookieId);
          const dev = sessions.get(rec.cookieId)?.devices?.find((x) => x.service_id === rec.sid);
          if (c && dev) startPlayer(card, c, dev);
        });
      }
    } else if (d.type === 'error') {
      const code = d.data?.code;
      status('Player: lỗi ' + (code ?? ''), 'error');
      if (!rec.connected && (Number(code) === 2001 || Number(code) === 2002)) {
        setOverlay(`<div>⚠️</div><div class="player-msg">Mất kết nối (code=${code})</div><button class="btn small" data-retry>Thử lại</button>`);
        overlay.querySelector('[data-retry]')?.addEventListener('click', () => {
          sessionCache.delete(rec.key); stopPlayer(rec.key); liveKeys.add(rec.key);
          const c = cookies.find((x) => x.id === rec.cookieId);
          const dev = sessions.get(rec.cookieId)?.devices?.find((x) => x.service_id === rec.sid);
          if (c && dev) startPlayer(card, c, dev);
        });
      }
    }
  });

  /* ---------------- auto trial ---------------- */
  async function runAutoTrial() {
    if (trialRunning) return;
    const now = Date.now();
    const targets = cookies.filter((c) => {
      if ((sessions.get(c.id)?.devices || []).length) return false;
      if (trialTried.has(c.id)) return false;
      return !c.trialAt || now - c.trialAt > TRIAL_COOLDOWN;
    });
    if (!targets.length) { toast('Mọi tài khoản đã có máy hoặc vừa thử trial — không cần mua thêm.'); return; }
    trialRunning = true;
    status(`Đang thử nhận trial cho ${targets.length} tài khoản…`, 'busy');
    let ok = 0;
    for (const c of targets) {
      c.trialAt = Date.now();
      trialTried.add(c.id);
      saveCookies();
      try {
        const res = await api('/api/trial', { cookie: c.value });
        if (res.ok !== false) {
          const devices = res.devices || [];
          sessions.set(c.id, { devices, cookieName: c.name, cookie: c.value, error: null });
          c.deviceCount = devices.length;
          for (const d of devices) ttlState.set(key(c.id, d.service_id), { ttl: remainingOf(d), at: Date.now() });
          ok += 1;
        } else if (res.error) {
          toast(`${c.name}: ${res.error}`);
        }
      } catch (e) { toast(`${c.name}: ${e.message}`); }
    }
    trialRunning = false;
    saveCookies(); renderCookieList(); renderGrid(); updateStats();
    status('Đã xử lý trial');
    toast(ok ? `Đã nhận trial cho ${ok} tài khoản.` : 'Chưa nhận được máy trial. Vui lòng thử lại sau.');
  }

  $('#trialBtn').addEventListener('click', () => {
    autoTrial = !autoTrial;
    $('#trialBtn').classList.toggle('on', autoTrial);
    $('#trialBtn').textContent = autoTrial ? '🎁 Auto trial: ON' : '🎁 Auto trial';
    if (autoTrial) runAutoTrial();
    else toast('Đã tắt auto trial.');
  });

  /* ---------------- refresh / init ---------------- */
  $('#refreshBtn').addEventListener('click', () => loadAll({ force: true }));
  $('#autoRefresh').addEventListener('change', (e) => {
    if (autoRefreshTimer) clearInterval(autoRefreshTimer);
    if (e.target.checked) {
      autoRefreshTimer = setInterval(() => {
        loadAll({ force: false });
        if (autoTrial) runAutoTrial();
      }, 60000);
    }
  });

  renderCookieList();
  loadAll({ force: true }).then(() => { if (autoTrial) runAutoTrial(); });
})();
