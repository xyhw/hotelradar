// test/compareService.test.mjs —— 竞争圈对比聚合：纯函数契约 + 路由契约
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  buildPriceCompareMatrix,
  buildCompetitorEvents,
  buildCompetitorSeries,
  matchCounterpartRoom,
} from '../src/services/compareService.mjs'
import { getComparePayloadWithCache } from '../src/routes/monitor.mjs'

test('buildPriceCompareMatrix ranks rows and computes gaps', () => {
  const my = { minPrice: 309 }
  const competitors = [
    { hotelId: 'a', hotelName: '如家精选', minPrice: 289 },
    { hotelId: 'b', hotelName: '全季', minPrice: 310 },
    { hotelId: 'c', hotelName: '汉庭', minPrice: 335 },
  ]
  const matrix = buildPriceCompareMatrix(my, competitors)
  // 排名按价格升序：如家(289)=第1、我(309)=第2、全季(310)=第3、汉庭(335)=第4
  assert.equal(matrix.length, 4)
  assert.equal(matrix[0].hotelId, 'a')
  assert.equal(matrix[0].rank, 1)
  assert.ok(matrix[1].isMine)
  assert.equal(matrix[1].rank, 2)
  // 价差：competitor 相对我 ±
  assert.deepEqual(matrix.find(r => r.hotelId === 'a').gap, { abs: -20, pct: -6.5 })
  assert.deepEqual(matrix.find(r => r.hotelId === 'b').gap, { abs: 1, pct: 0.3 })
})

test('buildPriceCompareMatrix tolerates missing prices', () => {
  const matrix = buildPriceCompareMatrix({ minPrice: null }, [
    { hotelId: 'a', hotelName: 'A', minPrice: 289 },
  ])
  assert.equal(matrix.length, 2)
  assert.equal(matrix.find(r => r.isMine).gap, null)   // 我方无价不算 gap
  assert.equal(matrix.find(r => r.hotelId === 'a').gap, null) // 对手有价但我无基准也不算
})

test('buildCompetitorEvents extracts price changes beyond noise threshold', () => {
  // nearbyHistory：主店各次采集的竞对快照序列（时间升序）
  const nearbyHistory = [
    { scrapedAt: '2026-09-23T10:00:00Z', nearby: [{ hotelId: 'a', name: '如家', minPrice: 299 }] },
    { scrapedAt: '2026-09-24T10:00:00Z', nearby: [{ hotelId: 'a', name: '如家', minPrice: 299 }] },
    { scrapedAt: '2026-09-25T10:00:00Z', nearby: [{ hotelId: 'a', name: '如家', minPrice: 289 }] },
  ]
  const events = buildCompetitorEvents(nearbyHistory, { noiseThreshold: 1 })
  assert.equal(events.length, 1)                       // 299→299 不算事件；299→289 算
  assert.equal(events[0].hotelId, 'a')
  assert.equal(events[0].from, 299)
  assert.equal(events[0].to, 289)
  assert.equal(events[0].diff, -10)
})

test('buildCompetitorSeries builds per-competitor price timeline from nearby snapshots', () => {
  const nearbyHistory = [
    { date: '09-23', scrapedAt: '2026-09-23T10:00:00Z', nearby: [{ hotelId: 'a', name: '如家', minPrice: 299 }] },
    { date: '09-24', scrapedAt: '2026-09-24T10:00:00Z', nearby: [{ hotelId: 'a', name: '如家', minPrice: 295 }, { hotelId: 'b', name: '全季', minPrice: 310 }] },
    { date: '09-25', scrapedAt: '2026-09-25T10:00:00Z', nearby: [{ hotelId: 'a', name: '如家', minPrice: 289 }, { hotelId: 'b', name: '全季', minPrice: 312 }] },
  ]
  const series = buildCompetitorSeries(nearbyHistory)
  assert.deepEqual(series.get('a'), [
    { date: '09-23', price: 299 }, { date: '09-24', price: 295 }, { date: '09-25', price: 289 },
  ])
  assert.deepEqual(series.get('b')?.map(p => p.price), [310, 312])  // b 首次出现从 09-24 起
})

test('matchCounterpartRoom matches exact name, then contains, then lowest-price fallback', () => {
  const myRooms = [{ name: '高级大床房', minPrice: 309 }, { name: '标准双床房', minPrice: 329 }]
  const compRooms = [{ name: '高级大床房', minPrice: 289 }, { name: '商务双床房', minPrice: 315 }]
  // 精确匹配
  assert.deepEqual(matchCounterpartRoom(myRooms, compRooms, '高级大床房'), { name: '高级大床房', minPrice: 289 })
  // 兜底：对方无同名房型 → 对方最低价房型
  assert.deepEqual(matchCounterpartRoom(myRooms, [{ name: '商务双床房', minPrice: 315 }], '标准双床房'), { name: '商务双床房', minPrice: 315 })
})

test('compare cache hit merges latest configured Ctrip price, rooms, and timeline', async () => {
  const cached = {
    matrix: [{ hotelId: '', hotelName: '我的酒店', minPrice: 300, isMine: true, gap: null, rank: 1 }],
    competitorRooms: {},
    competitorSeries: {},
    myRooms: [],
    mySeries: [],
  }
  let cacheKey = ''
  const result = await getComparePayloadWithCache('user-1', 'ctrip:main', {}, [
    { hotelId: 'ctrip:comp', name: '配置竞对' },
  ], {
    cacheGet: async (key) => { cacheKey = key; return cached },
    cacheSet: async () => assert.fail('cache hit should not write'),
    getUserEntitlements: async () => ({ premiumCompareEnabled: true, stockFieldVisible: true }),
    recordModel: {
      findOne: (query) => {
        assert.equal(query.hotelId, 'ctrip:comp')
        return { sort: () => ({ lean: async () => ({
          hotelId: 'ctrip:comp', hotelName: '独立采集名称', minPrice: 219,
          date: '2026-12-27', scrapedAt: new Date('2026-12-27T08:00:00Z'),
          rooms: [{ name: '携程大床房', minPrice: 219, stock: 2, status: '紧张' }],
        }) }) }
      },
    },
  })
  assert.equal(cacheKey, 'compare:user-1:ctrip:main')
  const competitor = result.matrix.find(row => row.hotelId === 'ctrip:comp')
  assert.equal(competitor.hotelName, '配置竞对')
  assert.equal(competitor.minPrice, 219)
  assert.equal(competitor.rank, 1)
  assert.deepEqual(result.competitorRooms['ctrip:comp'], [{ name: '携程大床房', minPrice: 219, stock: 2, status: '紧张' }])
  assert.deepEqual(result.competitorSeries['ctrip:comp'], [{ date: '2026-12-27', price: 219 }])
})

test('monitor routes expose compare endpoints', async () => {
  const src = (await import('node:fs')).readFileSync(new URL('../src/routes/monitor.mjs', import.meta.url), 'utf8')
  assert.ok(src.includes('/compare/:hotelId'), '缺少 compare 路由')
  assert.ok(src.includes('/compare/:hotelId/competitor/:competitorHotelId'), '缺少竞对下钻路由')
  assert.ok(src.includes('buildComparePayload'), '路由应使用 compareService 装配函数')
  assert.match(src, /monitor\.competitorHotels \|\| \[\]/)
  assert.match(src, /hotelName: configured\.name \|\| configured\.hotelName/)
})
