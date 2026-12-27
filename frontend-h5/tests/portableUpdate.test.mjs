import assert from 'node:assert/strict'
import test from 'node:test'
import { createPortableUpdater } from '../src/services/portableUpdate.mjs'

const available = { available: true, version: '1.2.3', currentVersion: '1.0.0', downloadSize: 1024 * 1024, body: '修复更新' }

test('发现更新后第二次点击才安装，保留可安装版本', async () => {
  const state = { status: 'idle', message: '' }
  const calls = []
  const action = createPortableUpdater(state, async command => { calls.push(command); return available })
  await action()
  assert.equal(state.status, 'available')
  assert.match(state.message, /1.2.3.*1.0 MB/)
  assert.deepEqual(calls, ['check_portable_update'])
  await action()
  assert.equal(state.status, 'downloading')
  assert.match(state.message, /已验证/)
  assert.deepEqual(calls, ['check_portable_update', 'install_portable_update'])
})

test('原生字符串错误直接显示，重试先重新检查版本', async () => {
  const state = { status: 'idle', message: '' }
  const calls = []
  const action = createPortableUpdater(state, async command => {
    calls.push(command)
    if (command === 'install_portable_update') throw '更新包签名校验失败'
    return available
  })
  await action()
  await action()
  assert.equal(state.status, 'error')
  assert.equal(state.message, '更新包签名校验失败')
  await action()
  assert.equal(calls.at(-1), 'check_portable_update')
  assert.equal(state.status, 'available')
})

test('未发布正式版本时不谎报已是最新', async () => {
  const state = { status: 'idle', message: '' }
  const action = createPortableUpdater(state, async () => ({ available: false, message: '尚未发布正式版本' }))
  await action()
  assert.equal(state.status, 'current')
  assert.equal(state.message, '尚未发布正式版本')
})

test('检查中或下载中忽略重复点击', async () => {
  for (const status of ['checking', 'downloading']) {
    const action = createPortableUpdater({ status, message: '' }, async () => assert.fail('重复调用'))
    await action()
  }
})
