import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { buildHotelPath, resolveAlertPath, resolveHotelContext } from '../src/utils/hotelNavigation.mjs'

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8')

test('hotel cards and legacy alerts retain their own hotel ID', () => {
  assert.equal(buildHotelPath('B / 2'), '/hotel?h=B%20%2F%202')
  assert.equal(resolveAlertPath({ hotelId: 'B' }), '/hotel?h=B')
  assert.equal(resolveAlertPath({ hotelId: 'B', actionUrl: '/hotel' }), '/hotel?h=B')
  assert.equal(resolveAlertPath({ hotelId: 'B', actionUrl: '/hotel/B' }), '/hotel/B')
  assert.equal(resolveAlertPath({}), '/decision')
})

test('legacy competitor alerts use the record hotel, never the selected hotel', () => {
  assert.equal(resolveAlertPath({ hotelId: 'B', actionUrl: '/circle/competitor/C' }), '/circle/competitor/C?h=B')
  assert.equal(resolveAlertPath({ hotelId: 'B', actionUrl: '/circle/competitor/C?h=B' }), '/circle/competitor/C?h=B')
  assert.equal(resolveAlertPath({ hotelId: 'B / 2', actionUrl: '/circle/competitor/C?tab=price#rooms' }), '/circle/competitor/C?tab=price&h=B%20%2F%202#rooms')
  assert.equal(resolveAlertPath({ actionUrl: '/circle/competitor/C' }), '/circle/competitor/C')
  assert.equal(resolveAlertPath({ hotelId: 'B', actionUrl: '/circle' }), '/circle?h=B')
  assert.equal(resolveAlertPath({ hotelId: 'B', actionUrl: '/circle/competitor/C?h=' }), '/circle/competitor/C?h=B')
  assert.equal(resolveAlertPath({ hotelId: 'B', actionUrl: '/circle/competitor/C?path=rooms' }), '/circle/competitor/C?path=rooms&h=B')
})

test('explicit hotel selection wins over global context only if it is claimed', () => {
  const hotels = [{ hotelId: 'A' }, { hotelId: 'B' }]
  assert.equal(resolveHotelContext(hotels, 'B', 'A'), 'B')
  assert.equal(resolveHotelContext(hotels, 'unknown', 'A'), '')
  assert.equal(resolveHotelContext(hotels, '', 'B'), 'B')
  assert.equal(resolveHotelContext(hotels, '', 'unknown'), 'A')
  assert.equal(resolveHotelContext([], 'B', 'A'), '')
})

test('page entry points wire hotel context and retain it on returning from a competitor', () => {
  const home = read('../src/pages/Home.vue')
  const workspace = read('../src/pages/HotelWorkspace.vue')
  const circle = read('../src/pages/CompetitorHub.vue')
  const detail = read('../src/pages/CompetitorDetail.vue')
  assert.match(home, /buildHotelPath\(item\.hotelId \|\|/)
  assert.match(home, /resolveAlertPath\(a\)/)
  for (const page of [workspace, circle]) {
    assert.match(page, /resolveHotelContext\(/)
    assert.match(page, /watch\(\(\) => route\.query\.h/)
  }
  assert.match(detail, /setCurrentHotelId\(requestedHotelId\)/)
  assert.match(detail, /path: '\/circle', query: \{ h: hotelId\.value \}/)
  assert.match(detail, /watch\(\[hotelId, compId\]/)
  assert.match(detail, /请选择主酒店/)
})

test('authentication callback does not render the application navigation', () => {
  const app = read('../src/App.vue')
  assert.match(app, /const isAuthPage = computed\([\s\S]*?\/auth\/callback/)
  assert.match(app, /v-if="desktop && !isAuthPage"/)
  assert.match(app, /desktop \|\| isAuthPage\.value/)
})
