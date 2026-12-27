(() => {
  const PATTERN = /getHotelRoomListInland|soa2\/15397\/json\/getHotelRoomList|getHotelRoomList|RoomList|saleRoom/i;
  const WAIT_MS = Number(window.__hrRoomWaitMs) || 25000;
  let latest = null;
  let latestAt = 0;
  let observedHotelId = '';
  let collecting = false;
  let attempt = null;
  let collectRunId = '';
  let lastPriceStats = { hidden: 0, visible: 0 };

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function currentTask() {
    const task = window.__hrTask;
    return task && typeof task === 'object' ? task : { mode: 'collect' };
  }

  function taskMode() {
    const mode = String(currentTask().mode || 'collect');
    return ['bind', 'add_own', 'add_competitor', 'collect'].includes(mode) ? mode : 'collect';
  }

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
        // 库存口径与后端 deriveRoomStock 对齐：
        //  - 售罄（isFullRoom / 按钮文案含售罄）→ 0
        //  - OTA 哨兵值（9999/99999/99990 等“不限量占位”）→ 未知(null)，绝不当成真实余量或“充足”
        //  - 正数 → 真实余量；缺失/非法 → 未知(null)
        let stock = null;
        const soldOut = bsi.isFullRoom === true || /已订完|订完|订满|满房|售罄/.test(String(bsi.buttonText || ''));
        const qn = Number(bsi.remainRoomQuantity);
        if (soldOut) {
          stock = 0;
        } else if (Number.isFinite(qn) && qn > 0) {
          stock = (qn === 9999 || qn === 99999 || qn === 99990) ? null : qn;
        }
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

  function queryHotelId() {
    try {
      const params = new URL(location.href).searchParams;
      const raw = params.get('hotelId') || params.get('hotelid') || '';
      return /^\d+$/.test(raw) ? raw : '';
    } catch { return ''; }
  }

  function isQueryDetailPath(pathname = location.pathname) {
    return /^\/hotels?\/detail\/?$/i.test(String(pathname || ''));
  }

  function isDetailPath(pathname = location.pathname) {
    const path = String(pathname || '');
    if (hotelIdFromPath(path)) return true;
    return isQueryDetailPath(path) && Boolean(queryHotelId());
  }

  function hotelIdFromPath(pathname = location.pathname) {
    const path = String(pathname || '');
    const numericMatch = path.match(/\/hotels?\/(\d+)(?:\.html|(?:\/|$))/i);
    if (numericMatch) return numericMatch[1];
    const seoMatch = path.match(/\/hotels?\/[^/]*hotel-detail-(\d+)(?:\/|$)/i);
    return seoMatch?.[1] || '';
  }

  function readHotel() {
    const id = hotelIdFromPath() || (isQueryDetailPath() ? queryHotelId() : '');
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

  function readPageLoginState() {
    try {
      const isLogin = window.__NEXT_DATA__?.props?.pageProps?.isLogin;
      if (typeof isLogin === 'boolean') return isLogin;
      const bodyText = String(document.body?.innerText || '').slice(0, 1600);
      if (/尊敬的会员|我的携程|退出登录/.test(bodyText)) return true;
      const header = document.querySelector('header') || document.querySelector('[class*="header"]');
      const controls = [...(header || document.body || {}).querySelectorAll?.('a,button') || []];
      const loginControl = controls.some((node) => {
        const text = String(node.textContent || '').trim();
        const href = String(node.getAttribute?.('href') || '');
        return /^(登录|注册|登录\/注册)$/.test(text) || /passport\.ctrip\.com\/user\/login/i.test(href);
      });
      return loginControl ? false : null;
    } catch { return null; }
  }

  function summarizeSales(root) {
    const d = root && root.data ? root.data : root;
    const raw = d && d.saleRoomMap;
    const sales = raw && (Array.isArray(raw) ? raw : Object.values(raw));
    const stats = { hidden: 0, visible: 0 };
    for (const sale of sales || []) {
      const info = (sale && sale.bookingStatusInfo) || {};
      if (info.isHidePrice === true || /登录/.test(String(info.buttonText || ''))) stats.hidden += 1;
      else if (Number((sale && sale.priceInfo && sale.priceInfo.price) || 0) > 0) stats.visible += 1;
    }
    stats.requiresLogin = stats.hidden > 0 && stats.visible === 0;
    return stats;
  }

  async function waitForNewerRoomList(sinceAt, timeoutMs) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (latestAt > sinceAt) return true;
      await sleep(250);
    }
    return false;
  }

  function ensurePanel() {
    if (!document.body || document.getElementById('hr-collector-panel')) return;
    const panel = document.createElement('aside');
    panel.id = 'hr-collector-panel';
    panel.style.cssText = 'position:fixed;right:18px;bottom:18px;z-index:2147483647;width:300px;padding:18px;border-radius:14px;background:#fff;box-shadow:0 8px 40px #0004;font:14px/1.5 sans-serif;color:#1e293b;border:2px solid #1989fa';
    const title = document.createElement('strong');
    title.textContent = 'HotelRadar 本地采集';
    title.style.cssText = 'display:block;font-size:18px;color:#0f5ead;margin-bottom:8px';
    // 顶部流程图：三步引导，用户一眼知道该走哪一步
    const flow = document.createElement('div');
    flow.id = 'hr-collector-flow';
    flow.style.cssText = 'display:flex;flex-direction:column;gap:6px;margin:2px 0 10px;padding:10px;border-radius:10px;background:#f1f7ff;border:1px solid #d6e6fb';
    const flowSteps = [
      '① 在右上角登录携程账号',
      '② 在 HotelRadar「本地携程采集」页粘贴本店链接添加',
      '③ 回到本页点「采集当前酒店」',
    ];
    flowSteps.forEach((text, i) => {
      const row = document.createElement('div');
      row.style.cssText = 'display:flex;align-items:center;gap:7px;font-size:12px;color:#334155;line-height:1.4';
      const dot = document.createElement('span');
      dot.style.cssText = 'flex:0 0 auto;width:6px;height:6px;border-radius:50%;background:#1989fa';
      const span = document.createElement('span');
      span.textContent = text;
      row.appendChild(dot);
      row.appendChild(span);
      flow.appendChild(row);
    });
    const loginBadge = document.createElement('div');
    loginBadge.id = 'hr-ctrip-login-status';
    loginBadge.textContent = '携程登录状态：正在检测…';
    loginBadge.style.cssText = 'margin:0 0 8px;padding:6px 9px;border-radius:7px;background:#f8fafc;color:#64748b;font-size:12px';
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
    let IDLE_TEXT = '采集当前酒店';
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

    const taskCopy = () => {
      const task = currentTask();
      const mode = taskMode();
      const main = task.mainHotelName ? ` · ${task.mainHotelName}` : '';
      if (mode === 'bind') {
        return {
          button: '已完成登录，返回',
          status: '请在右上角登录携程账号，登录成功后点下方按钮返回',
          steps: ['① 在右上角登录携程账号', '② 登录成功后点「已完成登录，返回」', '③ 回到 HotelRadar 继续操作'],
          banner: '携程账号绑定：登录后返回',
        };
      }
      if (mode === 'add_own') {
        return {
          button: '加入我的酒店',
          status: '请打开你的酒店详情页，核对酒店名和地址后加入',
          steps: ['① 搜索并打开你的酒店详情页', '② 核对酒店名、地址', '③ 点「加入我的酒店」'],
          banner: '添加我的酒店：搜索并打开目标酒店',
        };
      }
      if (mode === 'add_competitor') {
        return {
          button: '加入竞争圈',
          status: `请手动输入竞对酒店名称并打开详情页${main}`,
          steps: ['① 在携程搜索框手动输入竞对酒店名称', '② 打开目标酒店详情页', '③ 点「加入竞争圈」'],
          banner: `添加竞争圈酒店${main}：请手动搜索酒店名称`,
        };
      }
      return {
        button: '采集当前酒店',
        status: '打开酒店详情页后点击下方按钮采集',
        steps: ['① 登录携程账号（未登录时）', '② 搜索并打开目标酒店详情页', '③ 点「采集当前酒店」'],
        banner: '采集当前酒店：打开详情页后采集',
      };
    };

    const renderTaskBanner = () => {
      const copy = taskCopy();
      let banner = document.getElementById('hr-task-banner');
      if (!banner) {
        banner = document.createElement('div');
        banner.id = 'hr-task-banner';
        banner.style.cssText = 'position:fixed;top:10px;left:50%;transform:translateX(-50%);z-index:2147483647;max-width:min(720px,92vw);padding:8px 16px;border-radius:999px;background:#0f5ead;color:#fff;font:13px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;box-shadow:0 6px 18px #0f5ead55;text-align:center;pointer-events:none';
        (document.body || document.documentElement).appendChild(banner);
      }
      banner.textContent = copy.banner;
      banner.style.background = taskMode() === 'add_competitor' ? '#b45309' : '#0f5ead';
    };

    const renderLoginBadge = () => {
      const badge = document.getElementById('hr-ctrip-login-status');
      if (!badge) return;
      const state = readPageLoginState();
      if (state === true) {
        badge.textContent = '携程登录状态：已登录';
        badge.style.background = '#ecfdf5';
        badge.style.color = '#047857';
      } else if (state === false) {
        badge.textContent = '携程登录状态：未登录';
        badge.style.background = '#fff7ed';
        badge.style.color = '#c2410c';
      } else {
        badge.textContent = '携程登录状态：页面未提供明确状态；完成登录后可继续操作';
        badge.style.background = '#f8fafc';
        badge.style.color = '#64748b';
      }
    };

    const applyTaskUi = () => {
      const copy = taskCopy();
      IDLE_TEXT = copy.button;
      if (button.dataset.busy !== '1') {
        button.textContent = IDLE_TEXT;
        status.textContent = copy.status;
        button.onclick = runTaskAction;
      }
      flow.innerHTML = '';
      copy.steps.forEach((text) => {
        const row = document.createElement('div');
        row.style.cssText = 'display:flex;align-items:center;gap:7px;font-size:12px;color:#334155;line-height:1.4';
        const dot = document.createElement('span');
        dot.style.cssText = 'flex:0 0 auto;width:6px;height:6px;border-radius:50%;background:#1989fa';
        const span = document.createElement('span');
        span.textContent = text;
        row.appendChild(dot);
        row.appendChild(span);
        flow.appendChild(row);
      });
      renderTaskBanner();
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

    const doCollect = async () => {
      if (button.dataset.busy === '1') { status.textContent = '正在采集中，请稍候…'; return; }
      // 不强制 document.readyState==='complete'：携程常有统计/CDN 资源长时间挂起导致 load 永不完成，
      // 但详情页主体与房态接口此时已可用。只要已识别到酒店详情页即可尝试采集。
      const currentHotel = readHotel();
      if (!currentHotel) { status.textContent = '请先打开携程酒店详情页'; return; }
      setBusy();
      collectRunId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      try { window.__hrCollectStatus = 'collecting'; } catch {}
      button.textContent = '正在读取房价…';
      const watchdog = st(() => {
        if (button.dataset.busy === '1') {
          track.style.display = 'none';
          status.textContent = '采集超时，请重试';
          setResult(false, '采集超时 · 点击重试');
        }
      }, 90000);
      try {
        if (observedHotelId && observedHotelId !== currentHotel.id) latest = null;
        observedHotelId = currentHotel.id;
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
          window.__hrCollectStatus = 'failed';
          return;
        }
        setProgress(75, '已读取房态，正在解析房型…');
        button.textContent = '正在解析房型…';
        let normalizedRooms = normalizeRooms(latest);
        let hasPositivePrice = (normalizedRooms || []).some((r) => (r.rates || []).some((rt) => Number(rt.price) > 0));
        let stats = summarizeSales(latest);
        if (!hasPositivePrice && stats.hidden > 0) {
          const before = latestAt;
          if (await waitForNewerRoomList(before, Number(window.__hrPriceWaitMs) || 3000)) {
            normalizedRooms = normalizeRooms(latest);
            hasPositivePrice = (normalizedRooms || []).some((r) => (r.rates || []).some((rt) => Number(rt.price) > 0));
            stats = summarizeSales(latest);
          }
        }
        lastPriceStats = stats;
        if (!normalizedRooms.length || !hasPositivePrice) {
          track.style.display = 'none';
          const requiresLogin = stats.requiresLogin;
          const pageLoggedIn = readPageLoginState() === true;
          if (requiresLogin && pageLoggedIn) {
            status.textContent = '已登录携程，但暂未返回可售价格，请刷新或更换日期后重试';
            setResult(false, '已登录 · 未返回价格 · 点击重试');
            window.__hrCollectStatus = 'failed';
          } else {
            status.textContent = requiresLogin ? '价格需登录，请登录后点采集' : '未读取到可用房价，请确认入住日期和房型是否可订后重试';
            setResult(false, requiresLogin ? '需登录携程 · 登录后点采集' : '暂无可用房价 · 点击重试');
            window.__hrCollectStatus = requiresLogin ? 'need_login' : 'failed';
          }
          await reportState();
          return;
        }
        const { checkIn, checkOut } = readStayDates() || {};
        if (!checkIn || !checkOut || checkOut <= checkIn) {
          track.style.display = 'none';
          status.textContent = '无法读取携程页面的入住或离店日期，请刷新详情页后重试';
          setResult(false, '日期读取失败 · 点击重试');
          window.__hrCollectStatus = 'failed';
          return;
        }
        const hotel = readHotel() || currentHotel;
        // 读取本店坐标（详情页内嵌 __NEXT_DATA__.props.pageProps.hotelDetailResponse.hotelPositionInfo），
        // 随采集上报，后端回写 MonitorList.lat/lng，供竞争圈 geo 候选生成使用。
        let lat = null; let lng = null;
        try {
          const p = window.__NEXT_DATA__?.props?.pageProps?.hotelDetailResponse?.hotelPositionInfo;
          const nlat = Number(p?.lat); const nlng = Number(p?.lng);
          if (Number.isFinite(nlat) && Number.isFinite(nlng)) { lat = nlat; lng = nlng; }
        } catch {}
        const payload = { hotelId: hotel.id, hotelName: hotel.name, detailUrl: hotel.url, checkIn, checkOut, lat, lng, roomList: latest, rooms: normalizedRooms.length ? normalizedRooms : null, scrapedAt: new Date().toISOString() };
        try { window.__hrCtripAuto = window.__hrCtripAuto || {}; window.__hrCtripAuto.lastPayload = payload; } catch {}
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
          try { window.__hrCollectStatus = 'done_ok'; } catch {}
          await reportState();
          const roomCount = (normalizedRooms && normalizedRooms.length) || 0;
          const okMsg = `采集成功，已同步至 HotelRadar（${roomCount} 个房型）`;
          setProgress(100, okMsg);
          if (window.__hrAutoCollect) {
            // 后台自动采集（隐藏窗口）：不做可见倒计时，直接静默收尾
            window.__hrAutoCollect = 0;
            doFinish(okMsg);
          } else {
            // 用户手动采集：醒目展示成功结果并倒计时，倒计时结束再返回主界面并关闭本窗口
            beginFinish(okMsg, roomCount);
          }
        } else if (syncStatus === 'failed') {
          track.style.display = 'none';
          window.__hrAutoCollect = 0;
          const msg = String(result?.message || '请检查');
          // 方案 B：登录墙时留在详情页，明确提示“价格需登录，请登录后点采集”
          if (/需要登录|登录/.test(msg)) {
            status.textContent = '价格需登录才能读取：请在右上角登录携程后，再点本按钮采集';
            setResult(false, '需登录携程 · 登录后点采集');
          } else if (/加入我的酒店|未监控|HOTEL_NOT_MONITORED|先将当前携程酒店/.test(msg)) {
            // 关键体验修复：采集的店还没加入“我的酒店”，云端按 HOTEL_NOT_MONITORED 拒收。
            // 不再显示含糊的“云端未接收”，而是直接提供“一键加入并采集”按钮，把“添加”和“采集”合成一步。
            status.textContent = '这家酒店还没加入「我的酒店」。点下方按钮可一键加入并重新采集。';
            button.dataset.busy = '0';
            button.disabled = false;
            button.style.cursor = 'pointer';
            button.style.background = '#d97706';
            button.textContent = '＋ 加入我的酒店并采集';
            button.onclick = async () => {
              const h = readHotel();
              if (!h) { status.textContent = '请先打开携程酒店详情页'; return; }
              if (button.dataset.busy === '1') return;
              button.dataset.busy = '1';
              button.disabled = true;
              button.style.cursor = 'progress';
              const joinMsg = status.textContent;
              status.textContent = '正在加入「我的酒店」…';
              try {
                const invoke2 = window.__TAURI_INTERNALS__?.invoke;
                if (!invoke2) throw new Error('本地桥接未就绪');
                await invoke2('add_ctrip_hotel_to_monitor', { hotelId: h.id, hotelName: h.name, detailUrl: h.url });
                status.textContent = '已加入「我的酒店」，正在重新采集…';
                button.dataset.busy = '0';
                button.onclick = doCollect;
                await doCollect();
              } catch (e) {
                button.dataset.busy = '0';
                button.disabled = false;
                button.style.cursor = 'pointer';
                status.textContent = '加入失败：' + (e && e.message ? e.message : String(e)) + '。' + joinMsg;
              }
            };
          } else {
            status.textContent = `云端未接收：${msg}`;
            setResult(false, '采集失败 · 点击重试');
          }
        } else {
          setProgress(100, result?.message || '已保存到本地，正在自动同步云端…');
          setResult(false, '已存本地 · 待同步');
        }
      } catch (error) {
        const message = error && error.message ? error.message : String(error);
        track.style.display = 'none';
        window.__hrAutoCollect = 0;
        status.textContent = `采集失败：${message}`;
        setResult(false, '采集失败 · 点击重试');
        try { window.__hrCollectStatus = 'failed'; } catch {}
      } finally {
        window.__hrAutoCollect = 0;
        clearTimeout(watchdog);
      }
    };
    const finishTask = async (message) => {
      try {
        const invoke = window.__TAURI_INTERNALS__?.invoke;
        if (invoke) await invoke('finish_ctrip_task', { message });
      } catch {}
    };

    const addOwnHotel = async () => {
      const hotel = readHotel();
      if (!hotel) { status.textContent = '请先打开携程酒店详情页'; return; }
      if (button.dataset.busy === '1') return;
      setBusy();
      button.textContent = '正在加入我的酒店…';
      try {
        const invoke = window.__TAURI_INTERNALS__?.invoke;
        if (!invoke) throw new Error('本地采集桥接未就绪，请重启桌面软件');
        await invoke('add_ctrip_hotel_to_monitor', {
          hotelId: hotel.id,
          hotelName: hotel.name,
          detailUrl: hotel.url,
        });
        status.textContent = `已加入我的酒店：${hotel.name}`;
        setResult(true, '已加入我的酒店');
        await finishTask(`已加入我的酒店：${hotel.name}`);
      } catch (error) {
        const message = error && error.message ? error.message : String(error);
        status.textContent = `加入我的酒店失败：${message}`;
        setResult(false, '加入失败 · 点击重试');
      }
    };

    const addCompetitor = async () => {
      const hotel = readHotel();
      if (!hotel) { status.textContent = '请先打开竞对酒店详情页'; return; }
      const task = currentTask();
      if (!task.mainHotelId) {
        status.textContent = '缺少竞争圈主酒店，请从竞争圈页重新打开';
        return;
      }
      if (button.dataset.busy === '1') return;
      setBusy();
      button.textContent = '正在加入竞争圈…';
      try {
        const page = window.__NEXT_DATA__?.props?.pageProps?.hotelDetailResponse || {};
        const basic = page.hotelBasicInfo || {};
        const position = page.hotelPositionInfo || {};
        const invoke = window.__TAURI_INTERNALS__?.invoke;
        if (!invoke) throw new Error('本地采集桥接未就绪，请重启桌面软件');
        await invoke('add_ctrip_hotel_to_competitor', {
          hotelId: hotel.id,
          hotelName: hotel.name,
          detailUrl: hotel.url,
          mainHotelId: task.mainHotelId,
          city: basic.cityName || basic.city || '',
          address: basic.address || '',
          lat: Number.isFinite(Number(position.lat)) ? Number(position.lat) : null,
          lng: Number.isFinite(Number(position.lng)) ? Number(position.lng) : null,
        });
        status.textContent = `已加入竞争圈：${hotel.name}`;
        setResult(true, '已加入竞争圈');
        await finishTask(`已加入竞争圈：${hotel.name}`);
      } catch (error) {
        const message = error && error.message ? error.message : String(error);
        status.textContent = `加入竞争圈失败：${message}`;
        setResult(false, '加入失败 · 点击重试');
      }
    };

    const runTaskAction = async () => {
      const mode = taskMode();
      if (mode === 'add_competitor') return addCompetitor();
      if (mode === 'add_own') return addOwnHotel();
      if (mode === 'bind') {
        const loginState = readPageLoginState();
        if (loginState === false) {
          status.textContent = '还未检测到登录，请先在右上角登录携程账号';
          return;
        }
        // 详情页/新版首页经常不下发 isLogin。此时用户主动点击“已完成登录”即作为确认，
        // 由 Rust 持久化为待采集验证状态；真正 active 仍需成功采集或页面明确登录。
        await finishTask(loginState === true ? '携程账号已登录' : '已提交登录确认，下一次采集后验证');
        return;
      }
      return doCollect();
    };

    button.onclick = runTaskAction;
    // 供桌面端 Rust 调度器直接调用（不依赖按钮是否被点击/禁用），确保自动采集一定能触发
    window.__hrCtripAuto = window.__hrCtripAuto || {};
    window.__hrCtripAuto.collectNow = doCollect;
    window.__hrCtripAuto.startAttempt = next => {
      if (attempt === next || button.dataset.busy === '1' || !readHotel()) return;
      attempt = next;
      window.__hrAutoCollect = 1;
      return doCollect();
    };
    // 若调度器在面板就绪前就下发了“自动采集”请求，这里补执行
    if (window.__hrCtripAuto.pendingCollect) {
      window.__hrCtripAuto.pendingCollect = false;
      setTimeout(() => { try { doCollect(); } catch {} }, 300);
    }

    // 注意：不因 document.readyState!=='complete' 禁用按钮。
    // 携程常有统计/CDN 资源长时间挂起，未登录页面 readyState 可能永远停在 loading；
    // 若因此禁用按钮，自动采集将永远无法触发（只能空等超时）。
    // 采集按钮始终可点；页面未就绪时点击会在采集流程内给出“需登录/未读到房价”的明确提示。
    panel.append(title, flow, loginBadge, status, track, button);
    document.body.appendChild(panel);
    applyTaskUi();
    renderLoginBadge();
    setInterval(renderLoginBadge, 1500);
    window.addEventListener('hr-task-changed', applyTaskUi);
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
  (function () {
    if (location.hostname !== 'hotels.ctrip.com' || window.top !== window.self) return;
    const path = location.pathname;
    const detail = isDetailPath(path);
    if (!detail && path !== '/') return;
    const key = 'hr-blank-reload:' + path + (isQueryDetailPath(path) ? '?' + queryHotelId() : '');
    let scriptErrors = 0;
    let chunkError = false;
    window.addEventListener('error', event => {
      if (event.target?.tagName === 'SCRIPT') scriptErrors++;
      if (/ChunkLoadError|Loading chunk/.test(event.message)) chunkError = true;
    }, true);
    window.addEventListener('unhandledrejection', event => {
      if (event.reason?.name === 'ChunkLoadError') chunkError = true;
    });
    const isBlank = () => {
      const panel = document.getElementById('hr-collector-panel');
      const text = (document.body.innerText || '')
        .replace(panel?.innerText || '', '')
        .replace(document.getElementById('hr-loading-pill')?.innerText || '', '').trim();
      if (text && !/^(?:正在)?加载中[.…。]*$/.test(text)) return false;
      return !Array.from(document.querySelectorAll('input:not([type=hidden]),textarea,iframe'))
        .some(control => control.offsetWidth > 1 && control.offsetHeight > 1 &&
          (typeof getComputedStyle !== 'function' || getComputedStyle(control).visibility !== 'hidden'));
    };
    const busy = () => collecting || document.getElementById('hr-collector-button')?.dataset.busy === '1';
    const checkPage = () => {
      if (location.pathname !== path || !document.body) return;
      const panel = document.getElementById('hr-collector-panel');
      const blank = isBlank();
      let retry = false;
      try {
        if (!blank) sessionStorage.removeItem(key);
        else if (!busy() && sessionStorage.getItem(key) !== '1') {
          sessionStorage.setItem(key, '1');
          retry = true;
        }
      } catch {}
      reportState({ blank, retry, scriptErrors, chunkError });
      if (retry) return location.reload();
      if (!blank || !panel || busy()) return;
      const refresh = document.createElement('button');
      refresh.textContent = '携程页面未显示 · 重新加载';
      refresh.style.cssText = 'width:100%;padding:10px;margin-top:10px;color:#0f5ead;cursor:pointer';
      const canReload = () => {
        const samePage = location.pathname === path && panel.isConnected !== false;
        if (samePage && !busy() && isBlank()) return true;
        if (samePage && !isBlank()) {
          try { sessionStorage.removeItem(key); } catch {}
        }
        clearInterval(watcher);
        refresh.remove();
        return false;
      };
      const watcher = setInterval(canReload, 2000);
      refresh.onclick = () => { if (canReload()) location.reload(); };
      panel.appendChild(refresh);
    };
    setTimeout(checkPage, 7000);
  })();
  // 每次页面加载都把采集面板恢复到初始状态（隐藏的窗口重开时残留旧的“成功/倒计时”）；
  // 同时把“关闭”行为改成隐藏窗口，避免销毁 WebView2 导致重开卡死。
  (function () {
    const resetPanel = () => {
      if (collecting || attempt !== null) return;
      // 新页面/重开窗口：重置采集状态，避免上一轮 need_login/failed 残留导致立即失败
      try { window.__hrCollectStatus = 'idle'; } catch {}
      collectRunId = '';
      lastPriceStats = { hidden: 0, visible: 0 };
      const status = document.getElementById('hr-collector-status');
      const button = document.getElementById('hr-collector-button');
      const onDetail = Boolean(readHotel());
      if (status) { status.style.color = '#334155'; status.style.fontSize = '14px'; status.style.fontWeight = '400'; status.textContent = onDetail ? '点击下方按钮采集当前酒店' : '打开酒店详情页后点击下方按钮采集'; }
      if (button && button.dataset.busy !== '1') {
        button.disabled = false; button.dataset.busy = '0';
        button.style.background = '#0f5ead'; button.style.opacity = '1'; button.style.cursor = 'pointer';
        button.textContent = '采集当前酒店';
      }
      try { window.dispatchEvent(new Event('hr-task-changed')); } catch {}
    };
    if (document.readyState === 'complete') setTimeout(resetPanel, 50);
    else window.addEventListener('load', () => setTimeout(resetPanel, 50), { once: true });
    window.addEventListener('hr-reset-panel', resetPanel);
  })();
  setInterval(() => {
    try {
      const current = readHotel();
      if (current && observedHotelId && observedHotelId !== current.id) latest = null;
      if (location.hostname.endsWith('ctrip.com')) ensurePanel();
    } catch {}
  }, 1000);

  // 自动调度钩子：供桌面端 Rust 调度器驱动（云端下发任务 → 本地执行）。
  // 不改变手动点击行为，仅额外暴露：
  //   window.__hrCtripAuto.run()  → 触发一次“采集当前酒店”
  //   window.__hrCtripAuto.lastPayload  → 最近一次采集构建的上传载荷（含 hotelId/checkIn 等）
  window.__hrCtripAuto = window.__hrCtripAuto || {};
  // 调度器可能在采集面板创建前就调用：先挂起，等 ensurePanel 建好后自动执行
  // 注意：只在“真实 collectNow（面板就绪后定义）”尚未存在时兜底，避免覆盖它。
  if (typeof window.__hrCtripAuto.collectNow !== 'function') {
    window.__hrCtripAuto.collectNow = function () {
      window.__hrCtripAuto.pendingCollect = true;
      try { if (location.hostname.endsWith('ctrip.com')) ensurePanel(); } catch {}
    };
  }
  window.__hrCtripAuto.run = function () {
    try {
      const btn = document.getElementById('hr-collector-button');
      if (btn && btn.dataset.busy !== '1' && !btn.disabled) { btn.click(); return true; }
    } catch {}
    return false;
  };
  window.__hrCtripAuto.ready = function () {
    try {
      const btn = document.getElementById('hr-collector-button');
      // 不要求 readyState==='complete'（携程资源常挂起）；只要采集按钮存在且空闲即可
      return !!(btn && btn.dataset.busy !== '1' && !btn.disabled);
    } catch { return false; }
  };
  // 上报当前页面状态给 Rust（Rust 的 eval 读不回值，只能由页面主动上报）
  function reportState(render) {
    try {
      const invoke = window.__TAURI_INTERNALS__?.invoke;
      if (!invoke) return Promise.resolve();
      const host = location.hostname || '';
      const onCtrip = host.endsWith('ctrip.com');
      const onDetail = isDetailPath();
      // 登录态判定：只用携程 SSR 的 isLogin（布尔才采用）。首页通常有；详情页常缺失 →
      // 此时 loginKnown=false（“未知”），Rust 侧不会据此判失效，避免误报。
      // 真正是否失效，交给“采集结论 need_login”这个真实信号。
      let loggedIn = false;
      let loginKnown = false;
      try {
        const isLogin = window.__NEXT_DATA__?.props?.pageProps?.isLogin;
        if (typeof isLogin === 'boolean') { loggedIn = isLogin; loginKnown = true; }
      } catch {}
      const btn = document.getElementById('hr-collector-button');
      return invoke('ctrip_report_state', { state: {
        render,
        attempt,
        runId: collectRunId,
        url: location.href,
        onCtrip,
        onDetail,
        loggedIn,
        loginKnown,
        priceStats: lastPriceStats,
        hasButton: !!btn,
        busy: !!(btn && btn.dataset.busy === '1'),
        readyState: document.readyState,
        // 采集结论（供 Rust 调度器快速判断，避免空等超时）：
        //   idle / collecting / done_ok / need_login / failed
        collectStatus: (window.__hrCollectStatus || 'idle'),
      }}).catch(() => {});
    } catch {
      return Promise.resolve();
    }
  }
  window.__hrCtripAuto.report = reportState;
  setInterval(reportState, 3000);
})();
