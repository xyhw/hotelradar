import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const page = readFileSync(new URL('../src/pages/CtripLocal.vue', import.meta.url), 'utf8')
const app = readFileSync(new URL('../src/App.vue', import.meta.url), 'utf8')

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
