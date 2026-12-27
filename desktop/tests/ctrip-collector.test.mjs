import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import test from 'node:test'

const script = readFileSync(new URL('../src-tauri/ctrip-collector.js', import.meta.url), 'utf8')
const ROOM_URL = 'https://m.ctrip.com/restapi/soa2/33278/getHotelRoomListInland'
const collectCalls = (invocations) => invocations.filter(([command]) => command === 'collect_ctrip_current_hotel')

function createElementStub() {
  return {
    style: {}, id: '', textContent: '', children: [], dataset: {},
    append(...children) { this.children = children },
    appendChild(child) { (this.children = this.children || []).push(child); return child },
    scrollIntoView() {},
    prepend(child) { (this.children = this.children || []).unshift(child) },
    remove() {},
  }
}

function createHarness({ dateLabels = [], roomBody = '', href = 'https://hotels.ctrip.com/hotels/88524337.html?checkIn=2026-12-16&checkOut=2026-12-17', waitMs = 20, storage = new Map(), pageText = '酒店详情' } = {}) {
  const elements = new Map()
  const timers = []
  const listeners = {}
  const body = {
    pageText,
    get innerText() { return this.pageText + (elements.get('hr-collector-panel')?.innerText || '') },
    appendChild(element) { elements.set(element.id, element); return element },
  }
  const document = {
    body,
    head: body,
    documentElement: body,
    readyState: 'complete',
    title: '测试酒店预订价格',
    querySelector: (selector) => {
      if (selector === 'input[aria-label="入住日期"]') return { value: '2026-12-16' }
      if (selector === 'input[aria-label="离店日期"]') return { value: '2026-12-17' }
      return null
    },
    querySelectorAll: () => dateLabels.map((textContent) => ({ children: [], textContent })),
    getElementById: (id) => elements.get(id) || elements.get('hr-collector-panel')?.children.find(child => child.id === id) || null,
    createElement: () => createElementStub(),
  }
  const location = new URL(href)
  let reloads = 0
  location.reload = () => { reloads++ }
  const invocations = []
  const originalFetch = async (url) => {
    const text = typeof url === 'string' && /getHotelRoomListInland/.test(url) ? roomBody : ''
    return { clone: () => ({ text: async () => text }) }
  }
  const window = {
    __hrRoomWaitMs: waitMs,
    __hrNoTimers: true,
    fetch: originalFetch,
    scrollBy() {},
    addEventListener(type, listener) { listeners[type] = listener },
    dispatchEvent(event) { const listener = listeners[event?.type]; if (listener) listener(event) },
    __TAURI_INTERNALS__: { invoke: async (...args) => { invocations.push(args); return { status: 'synced', message: '采集成功，已同步至 HotelRadar' } } },
  }
  const context = {
    window,
    document,
    location,
    URL,
    XMLHttpRequest: class { open() {} send() {} },
    setInterval: () => 0,
    clearInterval: () => {},
    sessionStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key) },
    setTimeout: (callback, delay) => {
      if (delay < 1000) return setTimeout(callback, delay)
      timers.push(callback)
    },
    clearTimeout,
  }
  runInNewContext(script, context)
  const panel = elements.get('hr-collector-panel')
  const findById = (id) => panel.children.find((child) => child.id === id)
  const status = findById('hr-collector-status')
  const button = findById('hr-collector-button')
  return { window, document, location, status, button, invocations, panel, listeners, checkPage() { timers.splice(0).forEach(callback => callback()); return reloads } }
}

function setTask(h, task) {
  h.window.__hrTask = task
  h.window.dispatchEvent({ type: 'hr-task-changed' })
}

test('空白首页仅自动重试一次，仍空白时可手动刷新，恢复后清除重试标记', () => {
  const options = { href: 'https://hotels.ctrip.com/', storage: new Map(), pageText: '' }
  const first = createHarness(options)
  first.panel.innerText = 'HotelRadar 本地采集' + '操作提示'.repeat(20)
  first.listeners.error({ target: { tagName: 'SCRIPT' } })
  first.listeners.unhandledrejection({ reason: { name: 'ChunkLoadError' } })
  assert.equal(first.checkPage(), 1)
  const { render } = first.invocations[0][1].state
  assert.deepEqual({ ...render }, { blank: true, retry: true, scriptErrors: 1, chunkError: true })
  const second = createHarness(options)
  assert.equal(second.checkPage(), 0)
  const retry = second.panel.children.find(child => child.textContent.includes('重新加载'))
  assert.ok(retry)
  retry.onclick()
  assert.equal(second.checkPage(), 1)
  const ready = createHarness({ ...options, pageText: '酒店预订 国内酒店 搜索 入住时间 离店时间'.repeat(5) })
  assert.equal(ready.checkPage(), 0)
  assert.equal(options.storage.size, 0)
})

test('加载占位和隐藏控件不妨碍恢复，慢加载恢复后旧按钮不再刷新', () => {
  const options = { storage: new Map(), pageText: '加载中…' }
  const first = createHarness(options)
  first.document.querySelector = () => ({ offsetWidth: 0, offsetHeight: 0 })
  assert.equal(first.checkPage(), 1)
  const next = createHarness(options)
  assert.equal(next.checkPage(), 0)
  const retry = next.panel.children.find(child => child.textContent.includes('重新加载'))
  next.document.body.pageText = '携程酒店 已显示'
  retry.onclick()
  assert.equal(next.checkPage(), 0)
  assert.equal(options.storage.size, 0)
})

test('不刷新登录页、含搜索正文的主页、正在采集的详情页', () => {
  const login = createHarness({ href: 'https://passport.ctrip.com/user/login', pageText: '' })
  assert.equal(login.checkPage(), 0)
  const home = createHarness({ href: 'https://hotels.ctrip.com/', pageText: '搜索' })
  assert.equal(home.checkPage(), 0)
  const detail = createHarness({ pageText: '' })
  detail.button.dataset.busy = '1'
  assert.equal(detail.checkPage(), 0)
  const form = createHarness({ pageText: '' })
  form.document.querySelectorAll = () => [{ offsetWidth: 200, offsetHeight: 30 }]
  assert.equal(form.checkPage(), 0)
})

const ROOM_BODY = JSON.stringify({ data: { hotelBasicInfo: { name: '维也纳国际酒店' }, saleRoomMap: { s1: { physicalRoomId: 'p1', priceInfo: { price: 202 } } }, physicRoomMap: { p1: { id: 'p1', name: '高级景观大床房' } } } })

test('missing room data reports a retryable error on the button and re-enables it', async () => {
  const { button, status, invocations, window } = createHarness()
  awaiting: {
    await button.onclick()
  }
  assert.match(status.textContent, /未读取到房价数据/)
  assert.equal(button.disabled, false)
  assert.match(button.textContent, /点击重试/)
  assert.equal(collectCalls(invocations).length, 0)
  assert.equal(window.__hrCollectStatus, 'failed')
})

test('仅明确要求登录才提示登录，售罄和无价格不误报，不上传零价', async () => {
  for (const [bookingStatusInfo, expected] of [[{ buttonText: '登录查看' }, 'need_login'], [{ isFullRoom: true }, 'failed'], [{}, 'failed']]) {
    const roomBody = JSON.stringify({ data: { saleRoomMap: { room: { bookingStatusInfo } } } })
    const { button, window, invocations, document } = createHarness({ roomBody, href: 'https://hotels.ctrip.com/hotels/88524337.html' })
    document.querySelector = () => null
    await window.fetch(ROOM_URL, {})
    await button.onclick()
    assert.equal(window.__hrCollectStatus, expected)
    assert.equal(collectCalls(invocations).length, 0)
  }
})

test('已登录但价格被隐藏时上报 failed，不误报登录失效', async () => {
  const roomBody = JSON.stringify({
    data: { saleRoomMap: { room: { bookingStatusInfo: { isHidePrice: true, buttonText: '登录看低价' } } } },
  })
  const { button, window, invocations } = createHarness({ roomBody, href: 'https://hotels.ctrip.com/hotels/88524337.html' })
  window.__hrPriceWaitMs = 10
  window.__NEXT_DATA__ = { props: { pageProps: { isLogin: true } } }
  await window.fetch(ROOM_URL, {})
  await button.onclick()
  assert.equal(window.__hrCollectStatus, 'failed')
  assert.equal(collectCalls(invocations).length, 0)
  const report = invocations.filter(([command]) => command === 'ctrip_report_state').at(-1)
  assert.equal(report[1].state.collectStatus, 'failed')
  assert.equal(report[1].state.priceStats.hidden, 1)
})

test('旧任务的失败不能成为新一轮的采集结论，同一轮不重复触发', async () => {
  const { window, invocations } = createHarness()
  const auto = window.__hrCtripAuto
  await auto.startAttempt(101)
  auto.report()
  assert.equal(invocations.at(-1)[1].state.collectStatus, 'failed')
  const pending = auto.startAttempt(102)
  auto.report()
  assert.equal(invocations.at(-1)[1].state.attempt, 102)
  assert.equal(invocations.at(-1)[1].state.collectStatus, 'collecting')
  await pending
  auto.startAttempt(102)
  assert.equal(window.__hrCollectStatus, 'failed')
})

test('captured room-list network response is submitted and button shows success', async () => {
  const { button, status, window, invocations } = createHarness({ roomBody: ROOM_BODY })
  await window.fetch(ROOM_URL, {})
  await new Promise((resolve) => setTimeout(resolve, 0))
  await button.onclick()
  assert.equal(collectCalls(invocations).length, 1)
  const collect = collectCalls(invocations)[0]
  assert.equal(collect[0], 'collect_ctrip_current_hotel')
  assert.equal(collect[1].payload.hotelId, '88524337')
  assert.equal(collect[1].payload.roomList.data.saleRoomMap.s1.priceInfo.price, 202)
  assert.equal(window.__hrCollectStatus, 'done_ok')
  assert.match(status.textContent, /采集成功/)
  assert.match(button.textContent, /已同步/)
  assert.equal(button.disabled, true)
})

test('same hotel redirect from .html to /hotels/detail keeps captured rooms', async () => {
  const { button, window, invocations, location } = createHarness({
    roomBody: ROOM_BODY,
    href: 'https://hotels.ctrip.com/hotels/88524337.html',
    waitMs: 20,
  })
  await window.fetch(ROOM_URL, {})
  await new Promise((resolve) => setTimeout(resolve, 0))
  await button.onclick()
  assert.equal(collectCalls(invocations).length, 1)

  location.href = 'https://hotels.ctrip.com/hotels/detail?hotelId=88524337&checkIn=2026-12-16&checkOut=2026-12-17'
  button.dataset.busy = '0'
  button.disabled = false
  await button.onclick()
  assert.equal(collectCalls(invocations).length, 2)
})

test('add_competitor task adds the current hotel to the selected circle', async () => {
  const h = createHarness({ roomBody: ROOM_BODY })
  setTask(h, { mode: 'add_competitor', mainHotelId: 'ctrip:88524337', mainHotelName: '主店' })
  await h.button.onclick()
  const add = h.invocations.find(([command]) => command === 'add_ctrip_hotel_to_competitor')
  assert.ok(add, '应调用 add_ctrip_hotel_to_competitor')
  assert.equal(add[1].mainHotelId, 'ctrip:88524337')
  assert.equal(add[1].hotelId, '88524337')
  assert.ok(h.invocations.some(([command]) => command === 'finish_ctrip_task'))
  assert.equal(collectCalls(h.invocations).length, 0)
})

test('add_own task adds the current hotel to my hotels without collecting', async () => {
  const h = createHarness({ roomBody: ROOM_BODY })
  setTask(h, { mode: 'add_own' })
  await h.button.onclick()
  assert.ok(h.invocations.some(([command]) => command === 'add_ctrip_hotel_to_monitor'))
  assert.ok(h.invocations.some(([command]) => command === 'finish_ctrip_task'))
  assert.equal(collectCalls(h.invocations).length, 0)
})

test('采集面板登录状态徽标会随页面登录信号刷新', () => {
  const h = createHarness()
  const badge = h.panel.children.find((child) => child.id === 'hr-ctrip-login-status')
  assert.ok(badge)
  assert.match(badge.textContent, /未提供明确状态/)
  h.window.__NEXT_DATA__ = { props: { pageProps: { isLogin: true } } }
  // 在真实页面中由 1.5 秒 interval 调用；直接重跑相同渲染逻辑覆盖徽标更新。
  const match = script.match(/const renderLoginBadge = \(\) => \{[\s\S]*?\n    \};/)
  assert.ok(match)
  const render = new Function('document', 'readPageLoginState', match[0] + '; return renderLoginBadge')
  render(h.document, () => true)()
  assert.equal(badge.textContent, '携程登录状态：已登录')
})

test('bind task accepts an explicit login confirmation when Ctrip SSR omits isLogin', async () => {
  const h = createHarness()
  setTask(h, { mode: 'bind' })
  await h.button.onclick()
  const finish = h.invocations.find(([command]) => command === 'finish_ctrip_task')
  assert.ok(finish)
  assert.match(finish[1].message, /提交登录确认/)
  assert.equal(collectCalls(h.invocations).length, 0)
})

test('bind task still blocks when Ctrip explicitly reports logged out', async () => {
  const h = createHarness()
  h.window.__NEXT_DATA__ = { props: { pageProps: { isLogin: false } } }
  setTask(h, { mode: 'bind' })
  await h.button.onclick()
  assert.equal(h.invocations.some(([command]) => command === 'finish_ctrip_task'), false)
  assert.match(h.status.textContent, /还未检测到登录/)
})

test('reads displayed stay dates from page labels when URL has none', async () => {
  const { button, window, invocations } = createHarness({
    roomBody: ROOM_BODY,
    dateLabels: ['12月16日(周三)', '12月17日(周四)'],
    href: 'https://hotels.ctrip.com/hotels/88524337.html',
  })
  await window.fetch(ROOM_URL, {})
  await new Promise((resolve) => setTimeout(resolve, 0))
  await button.onclick()
  const collect = collectCalls(invocations)[0]
  assert.equal(collect[1].payload.checkIn, '2026-12-16')
  assert.equal(collect[1].payload.checkOut, '2026-12-17')
})

test('shows live progress on the button while collecting and submits once', async () => {
  const { button, window, invocations } = createHarness({ roomBody: ROOM_BODY, waitMs: 3000 })
  const pending = button.onclick()
  assert.equal(button.disabled, true)
  assert.match(button.textContent, /正在读取房价/)
  // second click during busy must not start another run
  await button.onclick()
  await window.fetch(ROOM_URL, {})
  await pending
  assert.equal(collectCalls(invocations).length, 1)
  assert.match(button.textContent, /已同步/)
})

test('未加店时（HOTEL_NOT_MONITORED）展示“加入我的酒店并采集”按钮，点击后先加店再重新采集', async () => {
  // 第 1 次 collect 返回未加店；加店后第 2 次 collect 返回成功
  let collectCalls = 0
  const invocations = []
  const { button, status, window } = (() => {
    const h = createHarness({ roomBody: ROOM_BODY })
    // 覆盖 invoke：模拟 collect 首次 not-monitored、加店成功后成功
    h.window.__TAURI_INTERNALS__.invoke = async (...args) => {
      invocations.push(args)
      if (args[0] === 'collect_ctrip_current_hotel') {
        collectCalls += 1
        if (collectCalls === 1) return { status: 'failed', message: '采集已保存到本地，但云端未接收：请先将当前携程酒店加入我的酒店' }
        return { status: 'synced', message: '采集成功，已同步至 HotelRadar' }
      }
      return { ok: true }
    }
    return h
  })()
  await window.fetch(ROOM_URL, {})
  await new Promise((resolve) => setTimeout(resolve, 0))
  await button.onclick()
  // 第一次采集后应出现“加入我的酒店并采集”按钮
  assert.match(button.textContent, /加入我的酒店/)
  assert.equal(button.disabled, false)
  // 点击“加入并采集”
  await button.onclick()
  assert.ok(invocations.some((a) => a[0] === 'add_ctrip_hotel_to_monitor'), '应调用 add_ctrip_hotel_to_monitor')
  assert.ok(invocations.some((a) => a[0] === 'collect_ctrip_current_hotel' && a[1].payload.hotelId === '88524337'), '应重新采集同一酒店')
  assert.equal(collectCalls, 2)
})

test('新版 /hotels/detail?hotelId= 详情页可识别、上报并采集，日期取自 URL', async () => {
  const href = 'https://hotels.ctrip.com/hotels/detail?hotelId=88524337&checkIn=2026-12-16&checkOut=2026-12-17&adult=2'
  const { button, window, invocations } = createHarness({ href, roomBody: ROOM_BODY })
  window.__hrCtripAuto.report()
  const reported = invocations.at(-1)
  assert.equal(reported[0], 'ctrip_report_state')
  assert.equal(reported[1].state.onDetail, true)

  await window.fetch(ROOM_URL, {})
  await new Promise((resolve) => setTimeout(resolve, 0))
  await button.onclick()
  const collect = collectCalls(invocations).at(-1)
  assert.equal(collect[0], 'collect_ctrip_current_hotel')
  assert.equal(collect[1].payload.hotelId, '88524337')
  assert.equal(collect[1].payload.detailUrl, href)
  assert.equal(collect[1].payload.checkIn, '2026-12-16')
  assert.equal(collect[1].payload.checkOut, '2026-12-17')
})

test('携程 SEO 附近酒店链接可识别并采集 slug 中的酒店 ID', async () => {
  const href = 'https://hotels.ctrip.com/hotels/Zhongmu-hotel-detail-48562599/Vienna-Hotel'
  const { button, window, invocations } = createHarness({ href, roomBody: ROOM_BODY })
  window.__hrCtripAuto.report()
  assert.equal(invocations.at(-1)[1].state.onDetail, true)

  await window.fetch(ROOM_URL, {})
  await new Promise((resolve) => setTimeout(resolve, 0))
  await button.onclick()
  const collect = collectCalls(invocations).at(-1)
  assert.equal(collect[1].payload.hotelId, '48562599')
  assert.equal(collect[1].payload.detailUrl, href)
})

test('新版详情页空白时自动重试一次，且不同酒店的重试标记互不影响', () => {
  const a = 'https://hotels.ctrip.com/hotels/detail?hotelId=88524337&checkIn=2026-12-16&checkOut=2026-12-17'
  const b = 'https://hotels.ctrip.com/hotels/detail?hotelId=12345678&checkIn=2026-12-16&checkOut=2026-12-17'
  const storage = new Map()
  const first = createHarness({ href: a, storage, pageText: '' })
  assert.equal(first.checkPage(), 1)
  const second = createHarness({ href: a, storage, pageText: '' })
  assert.equal(second.checkPage(), 0)
  const other = createHarness({ href: b, storage, pageText: '' })
  assert.equal(other.checkPage(), 1)
})

test('缺少或非法 hotelId 的新版路径不当作详情页', async () => {
  for (const href of [
    'https://hotels.ctrip.com/hotels/detail',
    'https://hotels.ctrip.com/hotels/detail?hotelId=abc',
    'https://hotels.ctrip.com/hotels/list?hotelId=88524337',
  ]) {
    const { button, status, window, invocations } = createHarness({ href, roomBody: ROOM_BODY })
    window.__hrCtripAuto.report()
    assert.equal(invocations.at(-1)[1].state.onDetail, false, href)
    await button.onclick()
    assert.match(status.textContent, /请先打开携程酒店详情页/)
    assert.equal(invocations.some((args) => args[0] === 'collect_ctrip_current_hotel'), false, href)
  }
})
