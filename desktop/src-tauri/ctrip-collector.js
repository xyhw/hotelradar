(() => {
  const PATTERN = /getHotelRoomListInland|soa2\/15397\/json\/getHotelRoomList|getHotelRoomList|RoomList|saleRoom/i;
  const WAIT_MS = Number(window.__hrRoomWaitMs) || 25000;
  let latest = null;
  let latestAt = 0;
  let observedHotelUrl = '';
  let collecting = false;

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function capture(value) {
    try {
      const data = typeof value === 'string' ? JSON.parse(value) : value;
      const root = data && data.data && data.data.saleRoomMap ? data : (data && data.saleRoomMap ? data : null);
      if (!root) return;
      latest = root;
      latestAt = Date.now();
      window.__hrCtripRoomResponse = latest;
    } catch {}
  }

  // 把携程 roomList 原始响应归一化成房型列表，供本地采集记录展示
  function normalizeRooms(root) {
    try {
      const d = root && root.data ? root.data : root;
      const saleRaw = d && d.saleRoomMap;
      if (!saleRaw) return [];
      const physRaw = d.physicRoomMap || {};
      const physList = Array.isArray(physRaw) ? physRaw : Object.values(physRaw);
      const byId = new Map(physList.map((p) => [String(p && p.id), p]));
      const sales = Array.isArray(saleRaw) ? saleRaw : Object.values(saleRaw);
      const groups = new Map();
      for (const s of sales) {
        if (!s) continue;
        const bsi = s.bookingStatusInfo || {};
        const hidden = bsi.isHidePrice === true || String(bsi.buttonText || '').includes('登录');
        const price = hidden ? 0 : (Number((s.priceInfo || {}).price) || 0);
        const stock = bsi.isFullRoom === true ? 0 : (Number(bsi.remainRoomQuantity) > 0 ? Number(bsi.remainRoomQuantity) : 0);
        const physId = String(s.physicalRoomId || '');
        const p = byId.get(physId) || {};
        const roomType = String(p.name || s.name || '未知房型');
        const key = physId || roomType;
        let g = groups.get(key);
        if (!g) {
          g = { roomType, area: (p.areaInfo || {}).title || '', bedType: (p.bedInfo || {}).title || '', rates: [] };
          groups.set(key, g);
        }
        g.rates.push({ name: [ (s.mealInfo || {}).title, (s.cancelInfo || {}).title ].filter(Boolean).join('·') || '标准价', price, quota: stock });
      }
      return [...groups.values()];
    } catch { return []; }
  }

  function patchFetch() {
    const original = window.fetch;
    if (typeof original !== 'function') return;
    window.fetch = function (...args) {
      const promise = original.apply(this, args);
      try {
        const request = args[0];
        const url = typeof request === 'string' ? request : request?.url || '';
        if (PATTERN.test(url)) promise.then((response) => response.clone().text().then(capture)).catch(() => {});
      } catch {}
      return promise;
    };
  }

  function patchXhr() {
    if (!window.XMLHttpRequest) return;
    const open = XMLHttpRequest.prototype.open;
    const send = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function (method, url, ...rest) {
      this.__hrCtripRoomList = PATTERN.test(String(url));
      return open.call(this, method, url, ...rest);
    };
    XMLHttpRequest.prototype.send = function (...args) {
      if (this.__hrCtripRoomList) this.addEventListener('load', () => capture(this.responseText));
      return send.apply(this, args);
    };
  }

  function readHotel() {
    const match = location.pathname.match(/\/hotels?\/(\d+)\.html/) || location.pathname.match(/\/hotels?\/(\d+)/);
    let queryHotelId = '';
    try {
      const params = new URL(location.href).searchParams;
      queryHotelId = params.get('hotelId') || params.get('hotelid') || '';
    } catch {}
    const id = match?.[1] || queryHotelId;
    if (!id) return null;
    const capturedName = latest?.hotelBasicInfo?.name || latest?.data?.hotelBasicInfo?.name;
    const titleName = (document.title || '').replace(/预订.*$/, '').trim();
    const h1 = document.querySelector('h1')?.textContent?.trim() || '';
    const name = String(capturedName || (h1 && !h1.includes('携程') ? h1 : '') || titleName || '').trim();
    return { id, name: name || `携程酒店 ${id}`, url: location.href };
  }

  function normalizeDate(value) {
    if (!value) return null;
    const m = String(value).match(/(\d{4})-(\d{2})-(\d{2})/);
    return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
  }

  function readStayDates() {
    try {
      const params = new URL(location.href).searchParams;
      const urlIn = normalizeDate(params.get('checkIn') || params.get('checkin'));
      const urlOut = normalizeDate(params.get('checkOut') || params.get('checkout'));
      if (urlIn && urlOut) return { checkIn: urlIn, checkOut: urlOut };
    } catch {}

    const inputIn = normalizeDate(document.querySelector('input[aria-label="入住日期"]')?.value);
    const inputOut = normalizeDate(document.querySelector('input[aria-label="离店日期"]')?.value);
    if (inputIn && inputOut) return { checkIn: inputIn, checkOut: inputOut };

    const labels = [...document.querySelectorAll('*')]
      .filter((element) => element.children.length === 0)
      .map((element) => element.textContent?.trim() || '')
      .filter((text) => /^\d{1,2}月\d{1,2}日(?:\([^)]*\))?$/.test(text));
    if (labels.length < 2) return null;

    const today = new Date();
    const parseLabel = (label, year) => {
      const m = label.match(/^(\d{1,2})月(\d{1,2})日/);
      if (!m) return null;
      const date = new Date(year, Number(m[1]) - 1, Number(m[2]));
      if (date.getFullYear() !== year || date.getMonth() !== Number(m[1]) - 1 || date.getDate() !== Number(m[2])) return null;
      return date;
    };
    const todayStart = new Date(today.getFullYear(), today.getMonth(), today.getDate());
    let checkInDate = parseLabel(labels[0], today.getFullYear());
    if (!checkInDate) return null;
    if (checkInDate < todayStart) checkInDate = parseLabel(labels[0], today.getFullYear() + 1);
    if (!checkInDate || checkInDate.getTime() - todayStart.getTime() > 370 * 86400000) return null;
    let checkOutDate = parseLabel(labels[1], checkInDate.getFullYear());
    if (checkOutDate && checkOutDate <= checkInDate) checkOutDate = parseLabel(labels[1], checkInDate.getFullYear() + 1);
    if (!checkOutDate || checkOutDate.getTime() - checkInDate.getTime() > 30 * 86400000) return null;
    const format = (date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
    return { checkIn: format(checkInDate), checkOut: format(checkOutDate) };
  }

  function scrollToRoomModule() {
    try {
      const candidates = [...document.querySelectorAll('h1,h2,h3,h4,div,span,button,a')];
      const target = candidates.find((el) => {
        const t = (el.textContent || '').trim();
        return t.length <= 8 && (t === '房型' || t === '选择房间' || t === '查看房型' || t === '房型列表');
      });
      if (target && typeof target.scrollIntoView === 'function') target.scrollIntoView({ block: 'center' });
    } catch {}
  }

  async function ensureRoomList(timeoutMs, onTick) {
    const start = Date.now();
    scrollToRoomModule();
    while (Date.now() - start < timeoutMs) {
      if (latest && Date.now() - latestAt < 120000) return true;
      try { window.scrollBy(0, 800); } catch {}
      if (onTick) onTick(Date.now() - start);
      await sleep(400);
    }
    return Boolean(latest && Date.now() - latestAt < 120000);
  }

  function ensurePanel() {
    if (!document.body || document.getElementById('hr-collector-panel')) return;
    const panel = document.createElement('aside');
    panel.id = 'hr-collector-panel';
    panel.style.cssText = 'position:fixed;right:18px;bottom:18px;z-index:2147483647;width:300px;padding:18px;border-radius:14px;background:#fff;box-shadow:0 8px 40px #0004;font:14px/1.5 sans-serif;color:#1e293b;border:2px solid #1989fa';
    const title = document.createElement('strong');
    title.textContent = 'HotelRadar 本地采集';
    title.style.cssText = 'display:block;font-size:18px;color:#0f5ead;margin-bottom:8px';
    const status = document.createElement('div');
    status.id = 'hr-collector-status';
    status.textContent = '打开酒店详情页后点击下方按钮采集';
    status.style.cssText = 'min-height:42px;color:#334155';
    const track = document.createElement('div');
    track.id = 'hr-collector-progress';
    track.style.cssText = 'display:none;height:8px;margin-top:10px;background:#e2e8f0;border-radius:999px;overflow:hidden';
    const bar = document.createElement('div');
    bar.id = 'hr-collector-progress-bar';
    bar.style.cssText = 'width:0;height:100%;background:linear-gradient(90deg,#1989fa,#0f5ead);border-radius:999px;transition:width .35s ease';
    track.appendChild(bar);
    const button = document.createElement('button');
    button.id = 'hr-collector-button';
    const IDLE_TEXT = '采集当前酒店';
    button.textContent = IDLE_TEXT;
    button.style.cssText = 'width:100%;padding:13px;margin-top:12px;border:0;border-radius:9px;background:#0f5ead;color:#fff;font-size:16px;font-weight:700;cursor:pointer;transition:background .2s ease';
    button.style.opacity = '1';
    button.dataset.busy = '0';
    let idleTimer = null;

    // 测试环境可关闭长定时器（__hrNoTimers）；生产环境下正常生效
    const st = (fn, ms) => (window.__hrNoTimers ? 0 : setTimeout(fn, ms));

    const setProgress = (percent, text) => {
      track.style.display = 'block';
      bar.style.width = `${Math.max(0, Math.min(100, percent))}%`;
      if (text) status.textContent = text;
    };
    const setIdle = () => {
      clearTimeout(idleTimer);
      collecting = false;
      button.dataset.busy = '0';
      button.disabled = false;
      button.style.background = '#0f5ead';
      button.style.opacity = '1';
      button.style.cursor = 'pointer';
      button.textContent = IDLE_TEXT;
    };
    const setBusy = () => {
      clearTimeout(idleTimer);
      collecting = true;
      button.dataset.busy = '1';
      button.disabled = true;
      button.style.background = '#0f5ead';
      button.style.opacity = '1';
      button.style.cursor = 'progress';
    };
    // 结束态：成功绿色 / 失败红色，按钮立即可再次点击，数秒后自动复位
    const setResult = (ok, text) => {
      clearTimeout(idleTimer);
      collecting = false;
      button.dataset.busy = '0';
      button.disabled = false;
      button.style.cursor = 'pointer';
      button.style.background = ok ? '#16a34a' : '#dc2626';
      button.textContent = text;
      idleTimer = st(() => { if (button.dataset.busy !== '1') setIdle(); }, ok ? 5000 : 9000);
    };

    // 成功后的“展示 + 倒计时 → 返回主界面并关闭携程窗口”
    let finishCalled = false;
    const doFinish = (msg) => {
      if (finishCalled) return;
      finishCalled = true;
      try {
        const invoke = window.__TAURI_INTERNALS__?.invoke;
        if (invoke) invoke('finish_ctrip_collection', { message: msg }).catch(() => {});
      } catch {}
    };
    const beginFinish = (msg, roomCount) => {
      collecting = false;
      button.dataset.busy = '0';
      button.disabled = true;
      button.style.background = '#16a34a';
      button.style.cursor = 'default';
      status.style.color = '#15803d';
      status.style.fontSize = '16px';
      status.style.fontWeight = '700';
      let left = 3;
      const render = () => { status.textContent = `✓ 采集成功！已同步 ${roomCount} 个房型，${left} 秒后返回主界面…`; button.textContent = `✓ 已同步 · ${left} 秒后返回`; };
      render();
      const iv = setInterval(() => {
        left -= 1;
        if (left <= 0) {
          clearInterval(iv);
          status.textContent = '✓ 采集成功，正在返回主界面…';
          button.textContent = '✓ 采集成功';
          setTimeout(() => doFinish(msg), 250);
        } else {
          render();
        }
      }, 1000);
    };

    button.onclick = async () => {
      if (button.dataset.busy === '1') { status.textContent = '正在采集中，请稍候…'; return; }
      if (document.readyState !== 'complete') { status.textContent = '页面加载中，请稍候后再采集'; return; }
      const currentHotel = readHotel();
      if (!currentHotel) { status.textContent = '请先打开携程酒店详情页'; return; }
      setBusy();
      button.textContent = '正在读取房价…';
      const watchdog = st(() => {
        if (button.dataset.busy === '1') {
          track.style.display = 'none';
          status.textContent = '采集超时，请重试';
          setResult(false, '采集超时 · 点击重试');
        }
      }, 90000);
      try {
        if (observedHotelUrl !== currentHotel.url) {
          if (observedHotelUrl) latest = null;
          observedHotelUrl = currentHotel.url;
        }
        setProgress(8, '正在定位房型数据…');
        const ready = await ensureRoomList(WAIT_MS, (elapsed) => {
          const sec = Math.max(1, Math.round(elapsed / 1000));
          button.textContent = `正在读取房价…${sec}s`;
          setProgress(15 + Math.min(55, (elapsed / WAIT_MS) * 55), `正在读取房价数据…已等待 ${sec} 秒（可继续让页面加载）`);
        });
        if (!ready) {
          track.style.display = 'none';
          status.textContent = '未读取到房价数据，请向下滚动页面，待房型列表出现后重试';
          setResult(false, '未读到房价 · 点击重试');
          return;
        }
        setProgress(75, '已读取房态，正在解析房型…');
        button.textContent = '正在解析房型…';
        const { checkIn, checkOut } = readStayDates() || {};
        if (!checkIn || !checkOut || checkOut <= checkIn) {
          track.style.display = 'none';
          status.textContent = '无法读取携程页面的入住或离店日期，请刷新详情页后重试';
          setResult(false, '日期读取失败 · 点击重试');
          return;
        }
        const hotel = readHotel() || currentHotel;
        const normalizedRooms = normalizeRooms(latest);
        const payload = { hotelId: hotel.id, hotelName: hotel.name, detailUrl: hotel.url, checkIn, checkOut, roomList: latest, rooms: normalizedRooms.length ? normalizedRooms : null, scrapedAt: new Date().toISOString() };
        const invoke = window.__TAURI_INTERNALS__?.invoke;
        if (!invoke) throw new Error('本地采集桥接未就绪，请重启桌面软件');
        setProgress(90, '正在上传至 HotelRadar…');
        button.textContent = '正在上传…';
        const upload = invoke('collect_ctrip_current_hotel', { payload });
        const result = window.__hrNoTimers
          ? await upload
          : await Promise.race([upload, new Promise((_, reject) => setTimeout(() => reject(new Error('上传超时，请检查云端连接或稍后重试')), 40000))]);
        const syncStatus = result?.status;
        if (syncStatus === 'synced') {
          const roomCount = (normalizedRooms && normalizedRooms.length) || 0;
          const okMsg = `采集成功，已同步至 HotelRadar（${roomCount} 个房型）`;
          setProgress(100, okMsg);
          // 醒目展示成功结果并倒计时，倒计时结束再返回主界面并关闭本窗口
          beginFinish(okMsg, roomCount);
        } else if (syncStatus === 'failed') {
          track.style.display = 'none';
          status.textContent = `已存本地，但云端未接收：${result?.message || '请检查'}（可在主界面点“立即同步/重试失败”）`;
          setResult(false, '已存本地 · 云端同步失败');
        } else {
          setProgress(100, result?.message || '已保存到本地，正在自动同步云端…');
          setResult(false, '已存本地 · 待同步');
        }
      } catch (error) {
        const message = error && error.message ? error.message : String(error);
        track.style.display = 'none';
        status.textContent = `采集失败：${message}`;
        setResult(false, '采集失败 · 点击重试');
      } finally {
        clearTimeout(watchdog);
      }
    };

    // 页面加载期间在按钮上给出反馈，并在未加载完时禁用采集，加载完成后自动恢复
    let loadingShown = false;
    setInterval(() => {
      try {
        if (button.dataset.busy === '1') return;
        if (document.readyState === 'complete') {
          if (loadingShown) { loadingShown = false; setIdle(); }
          return;
        }
        if (!loadingShown) {
          loadingShown = true;
          button.disabled = true;
          button.style.background = '#94a3b8';
          button.style.cursor = 'progress';
          button.textContent = '页面加载中…';
        }
      } catch {}
    }, 500);
    panel.append(title, status, track, button);
    document.body.appendChild(panel);
  }

  function ensureNavProgress() {
    if (document.getElementById('hr-nav-progress')) return;
    const root = document.documentElement || document.body;
    if (!root) return;
    // 慢页面可见提示：加载超过 1.2 秒才出现“正在打开页面…”，加载完成或 20 秒兜底后移除
    try {
      if (!document.getElementById('hr-loading-pill')) {
        const pill = document.createElement('div');
        pill.id = 'hr-loading-pill';
        pill.textContent = '正在打开页面…';
        pill.style.cssText = 'position:fixed;top:14px;left:50%;transform:translateX(-50%);z-index:2147483647;padding:8px 16px;border-radius:999px;background:#0f5ead;color:#fff;font:13px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;box-shadow:0 6px 18px rgba(15,94,173,.32);display:none;align-items:center;gap:8px;pointer-events:none';
        const dot = document.createElement('span');
        dot.style.cssText = 'display:inline-block;width:14px;height:14px;border:2px solid rgba(255,255,255,.4);border-top-color:#fff;border-radius:50%;animation:hr-spin .8s linear infinite';
        pill.prepend(dot);
        if (!document.getElementById('hr-spin-style')) {
          const st = document.createElement('style');
          st.id = 'hr-spin-style';
          st.textContent = '@keyframes hr-spin{to{transform:rotate(360deg)}}';
          (document.head || document.documentElement).appendChild(st);
        }
        (document.body || root).appendChild(pill);
        const revealTimer = setTimeout(() => { try { pill.style.display = 'inline-flex'; } catch {} }, 1200);
        const hidePill = () => { try { clearTimeout(revealTimer); pill.remove(); } catch {} };
        if (document.readyState === 'complete') { clearTimeout(revealTimer); }
        else {
          window.addEventListener('load', hidePill, { once: true });
          setTimeout(hidePill, 20000);
        }
      }
    } catch {}
    const bar = document.createElement('div');
    bar.id = 'hr-nav-progress';
    bar.style.cssText = 'position:fixed;top:0;left:0;height:3px;width:0;z-index:2147483647;background:linear-gradient(90deg,#1989fa,#0f5ead);transition:width .25s ease;pointer-events:none';
    root.appendChild(bar);
    let width = 6;
    bar.style.width = width + '%';
    const timer = setInterval(() => {
      width += width < 60 ? 9 : width < 85 ? 3 : 0;
      if (width > 90) width = 90;
      bar.style.width = width + '%';
    }, 260);
    const finish = () => {
      clearInterval(timer);
      bar.style.width = '100%';
      setTimeout(() => { bar.style.opacity = '0'; bar.style.transition = 'width .2s ease, opacity .4s ease'; }, 220);
      setTimeout(() => { try { bar.remove(); } catch {} }, 720);
    };
    if (document.readyState === 'complete') {
      finish();
    } else {
      window.addEventListener('load', finish, { once: true });
      if (document.readyState === 'interactive') finish();
    }
  }

  try { patchFetch(); } catch {}
  try { patchXhr(); } catch {}
  try { ensureNavProgress(); } catch {}
  try { ensurePanel(); } catch {}
  // 每次页面加载都把采集面板恢复到初始状态（隐藏的窗口重开时残留旧的“成功/倒计时”）；
  // 同时把“关闭”行为改成隐藏窗口，避免销毁 WebView2 导致重开卡死。
  (function () {
    const resetPanel = () => {
      const status = document.getElementById('hr-collector-status');
      const button = document.getElementById('hr-collector-button');
      const onDetail = Boolean(readHotel());
      if (status) { status.style.color = '#334155'; status.style.fontSize = '14px'; status.style.fontWeight = '400'; status.textContent = onDetail ? '点击下方按钮采集当前酒店' : '打开酒店详情页后点击下方按钮采集'; }
      if (button && button.dataset.busy !== '1') {
        button.disabled = false; button.dataset.busy = '0';
        button.style.background = '#0f5ead'; button.style.opacity = '1'; button.style.cursor = 'pointer';
        button.textContent = '采集当前酒店';
      }
    };
    if (document.readyState === 'complete') setTimeout(resetPanel, 50);
    else window.addEventListener('load', () => setTimeout(resetPanel, 50), { once: true });
    window.addEventListener('hr-reset-panel', resetPanel);
  })();
  setInterval(() => {
    try {
      if (observedHotelUrl && observedHotelUrl !== location.href) latest = null;
      if (location.hostname.endsWith('ctrip.com')) ensurePanel();
    } catch {}
  }, 1000);
})();
