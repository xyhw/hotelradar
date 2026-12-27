import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { extractCtripHotelId } from '../../shared/ctripHotel.mjs'

const page = readFileSync(new URL('../src/pages/CtripLocal.vue', import.meta.url), 'utf8')
const app = readFileSync(new URL('../src/App.vue', import.meta.url), 'utf8')
const portableUpdater = readFileSync(new URL('../src/services/portableUpdate.mjs', import.meta.url), 'utf8')
const hotelParser = readFileSync(new URL('../../shared/ctripHotel.mjs', import.meta.url), 'utf8')

test('desktop update command uses portable updater module', () => {
  assert.match(app, /createPortableUpdater\(\s*update\s*,/)
  assert.match(portableUpdater, /install_portable_update/)
  assert.match(portableUpdater, /检查更新/)
})

test('价格需登录不等于会话已过期，不能同时显示采集成功', () => {
  assert.equal(page.includes('携程登录已失效'), false)
  const warning = page.split('function onLoginExpired')[1].split('function onCollectNotice')[0]
  assert.equal(warning.includes('showNotice('), false)
  assert.match(warning, /notice\.value = ''/)
  assert.match(page, /function onCollectNotice[^}]*loginExpired\.value = false/)
})

test('在采集页直接显示的提醒不缓存到下次访问', () => {
  for (const key of ['hr-ctrip-login-expired', 'hr-collect-notice']) {
    const beforeWrite = app.split(`sessionStorage.setItem('${key}'`)[0]
    assert.ok(beforeWrite.lastIndexOf(`if (router.currentRoute.value.path !== '/ctrip-local')`) > beforeWrite.lastIndexOf('await listen('))
  }
})

test('携程酒店添加框使用严格的共享详情链接解析器', () => {
  assert.ok(page.includes('extractCtripHotelId(ctripLink.value)'))
  assert.match(page, /搜索添加我的酒店/)
  assert.ok(hotelParser.includes('hotel-detail-'))
  assert.ok(hotelParser.includes("url.hostname.toLowerCase() !== 'hotels.ctrip.com'"))
  assert.equal(extractCtripHotelId('http://hotels.ctrip.com/hotel/132615689.html?cityid=350'), '132615689')
  assert.equal(extractCtripHotelId('https://hotels.ctrip.com/hotels/Zhongmu-hotel-detail-48562599/Vienna-Hotel'), '48562599')
  assert.equal(extractCtripHotelId('https://hotels.ctrip.com.evil.example/hotels/132615689.html'), '')
})
