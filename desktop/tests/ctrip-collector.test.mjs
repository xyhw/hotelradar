import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import test from 'node:test'

const script = readFileSync(new URL('../src-tauri/ctrip-collector.js', import.meta.url), 'utf8')
const ROOM_URL = 'https://m.ctrip.com/restapi/soa2/33278/getHotelRoomListInland'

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

function createHarness({ dateLabels = [], roomBody = '', href = 'https://hotels.ctrip.com/hotels/88524337.html?checkIn=2026-12-16&checkOut=2026-12-17', waitMs = 20 } = {}) {
  const elements = new Map()
  const body = { innerText: '酒店详情', appendChild(element) { elements.set(element.id, element); return element } }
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
    getElementById: (id) => elements.get(id) || null,
    createElement: () => createElementStub(),
  }
  const location = { href, hostname: 'hotels.ctrip.com', pathname: '/hotels/88524337.html' }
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
    addEventListener() {},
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
    setTimeout,
    clearTimeout,
  }
  runInNewContext(script, context)
  const panel = elements.get('hr-collector-panel')
  const status = panel.children[1]
  const button = panel.children[3]
  return { window, status, button, invocations }
}

const ROOM_BODY = JSON.stringify({ data: { hotelBasicInfo: { name: '维也纳国际酒店' }, saleRoomMap: { s1: { physicalRoomId: 'p1', priceInfo: { price: 202 } } }, physicRoomMap: { p1: { id: 'p1', name: '高级景观大床房' } } } })

test('missing room data reports a retryable error on the button and re-enables it', async () => {
  const { button, status, invocations } = createHarness()
  awaiting: {
    await button.onclick()
  }
  assert.match(status.textContent, /未读取到房价数据/)
  assert.equal(button.disabled, false)
  assert.match(button.textContent, /点击重试/)
  assert.equal(invocations.length, 0)
})

test('captured room-list network response is submitted and button shows success', async () => {
  const { button, status, window, invocations } = createHarness({ roomBody: ROOM_BODY })
  await window.fetch(ROOM_URL, {})
  await new Promise((resolve) => setTimeout(resolve, 0))
  await button.onclick()
  assert.equal(invocations.length, 1)
  assert.equal(invocations[0][0], 'collect_ctrip_current_hotel')
  assert.equal(invocations[0][1].payload.hotelId, '88524337')
  assert.equal(invocations[0][1].payload.roomList.data.saleRoomMap.s1.priceInfo.price, 202)
  assert.match(status.textContent, /采集成功/)
  assert.match(button.textContent, /已同步/)
  assert.equal(button.disabled, true)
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
  assert.equal(invocations[0][1].payload.checkIn, '2026-12-16')
  assert.equal(invocations[0][1].payload.checkOut, '2026-12-17')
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
  assert.equal(invocations.length, 1)
  assert.match(button.textContent, /已同步/)
})
