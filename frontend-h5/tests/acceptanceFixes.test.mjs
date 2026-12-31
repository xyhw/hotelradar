import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { priceFluctuation, priceChange } from '../src/utils/priceFluctuation.mjs'

const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8')

test('Ctrip daily history shows price fluctuation instead of stock claims', () => {
  const workspace = read('../src/pages/HotelWorkspace.vue')
  assert.ok(workspace.includes('v-if="isCtrip" class="ok-badge"'))
  assert.ok(workspace.includes('priceFluctuation(d.scrapes.map(s => s.minPrice))'))
  assert.ok(workspace.includes('v-if="isCtrip" class="scrape-stock"'))
  assert.ok(workspace.includes('priceChange(s.minPrice, d.scrapes[idx + 1]?.minPrice)'))
  assert.equal(priceFluctuation([200, 220, 210]), '价格波动 10%')
  assert.equal(priceFluctuation([200]), '样本不足')
  assert.equal(priceChange(210, 200), '较上次 +¥10')
  assert.equal(priceChange(200, 210), '较上次 -¥10')
})

test('configured competitors remain named while compare data is empty', () => {
  const hub = read('../src/pages/CompetitorHub.vue')
  assert.ok(hub.includes('pendingCompetitors'))
  assert.ok(hub.includes('hotel.name || hotel.hotelName || hotel.hotelId'))
  assert.ok(hub.includes('等待采集价格'))
  assert.match(hub, /@click="goDetail\(String\(hotel\.hotelId\)\)"/)
  assert.match(hub, /@click="collectCompetitor\(hotel\)"/)
  assert.ok(hub.includes('triggerRefresh(hotelId)'))
})

test('Ctrip competitor/search flow is explicit and candidate refresh is hidden', () => {
  const competitors = read('../src/pages/Competitors.vue')
  const search = read('../src/pages/Search.vue')
  assert.match(competitors, /v-if="!isCtrip"[^>]*@click="refreshCandidates"/)
  assert.ok(search.includes('不会自动推荐附近酒店'))
  assert.ok(search.includes('管理竞争圈酒店'))
})

test('desktop updater uses concise inline progress instead of release-note overflow', () => {
  const app = read('../src/App.vue')
  const updater = read('../src/services/portableUpdate.mjs')
  assert.ok(app.includes('update-progress-fill'))
  assert.ok(app.includes('立即更新'))
  assert.ok(app.includes('稍后'))
  assert.ok(app.includes("listen('hotelradar-update-progress'"))
  assert.ok(app.includes('showDesktopNotice(msg)'))
  assert.ok(app.includes('class="desktop-toast"'))
  assert.ok(!updater.includes('result.body ?'))
})

test('local Ctrip page uses one state-driven primary action and folds secondary operations', () => {
  const page = read('../src/pages/CtripLocal.vue')
  assert.ok(page.includes('打开携程，开始采集'))
  assert.ok(page.includes('primaryActionLabel'))
  assert.ok(page.includes('primaryActionHint'))
  assert.ok(page.includes('更多操作'))
  assert.ok(page.includes('立即上传到云端'))
  assert.ok(page.includes('重试失败记录'))
  assert.ok(page.includes('清理本机已上传记录'))
  assert.ok(page.includes('采集说明'))
  assert.ok(page.includes('通过携程链接或酒店 ID 添加'))
  assert.ok(!page.includes('add-own-link'))
  assert.ok(!page.includes('登录和酒店操作共用一个携程浏览器窗口'))
})

test('desktop shared navigation and popup viewport reserve the 236px sidebar', () => {
  const app = read('../src/App.vue')
  const workspace = read('../src/pages/HotelWorkspace.vue')
  assert.ok(app.includes('page-navigation'))
  assert.ok(app.includes('showBackButton'))
  assert.ok(app.includes('hotelradar-desktop'))
  assert.ok(app.includes('calc(100% - 236px)'))
  assert.ok(workspace.includes('添加我的酒店'))
})
