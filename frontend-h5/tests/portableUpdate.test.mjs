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
  assert.equal(state.progress.percent, 0)
  assert.equal(state.progress.version, '1.2.3')
  assert.deepEqual(calls, ['check_portable_update'])
  await action()
  assert.equal(state.status, 'downloading')
  assert.match(state.message, /已验证/)
  assert.deepEqual(calls, ['check_portable_update', 'install_portable_update'])
})

test('下载进度通过事件实时显示，并在安装完成后解绑监听器', async () => {
  const state = { status: 'idle', message: '', progress: null }
  const calls = []
  let progressHandler
  let unlistened = false
  const action = createPortableUpdater(
    state,
    async (command) => {
      calls.push(command)
      if (command === 'check_portable_update') return available
      progressHandler({ payload: { phase: 'downloading', received: 512 * 1024, total: 1024 * 1024 } })
      assert.equal(state.progress.percent, 50)
      assert.match(state.message, /50%（0.5 \/ 1.0 MB）/)
      progressHandler({ payload: { phase: 'verifying', received: 1024 * 1024, total: 1024 * 1024 } })
      assert.equal(state.progress.percent, 100)
      assert.match(state.message, /下载完成，正在验证更新签名/)
      return undefined
    },
    async (handler) => { progressHandler = handler; return () => { unlistened = true } },
  )
  await action()
  await action()
  assert.equal(state.status, 'downloading')
  assert.match(state.message, /更新已验证/)
  assert.equal(state.progress.percent, 100)
  assert.equal(unlistened, true)
  assert.deepEqual(calls, ['check_portable_update', 'install_portable_update'])
})

test('可稍后关闭更新提示且不会遗留可安装版本', async () => {
  const state = { status: 'idle', message: '', progress: null }
  const calls = []
  const action = createPortableUpdater(state, async command => { calls.push(command); return available })
  await action()
  action.dismiss()
  assert.equal(state.status, 'idle')
  assert.equal(state.message, '')
  await action()
  assert.deepEqual(calls, ['check_portable_update', 'check_portable_update'])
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

test('完整发行说明不挤入侧栏更新提示', async () => {
  const state = { status: 'idle', message: '' }
  const action = createPortableUpdater(state, async () => ({ ...available, body: '很长的发行说明\n'.repeat(500) }))
  await action()
  assert.equal(state.message, '新版本 1.2.3 · 1.0 MB')
  assert.equal(state.message.includes('发行说明'), false)
})

test('安装失败仍解绑进度事件，重试时清空旧进度', async () => {
  const state = { status: 'idle', message: '', progress: null }
  let handler
  let cleanupCount = 0
  const action = createPortableUpdater(state, async command => {
    if (command === 'check_portable_update') return available
    handler({ payload: { phase: 'downloading', received: 512 * 1024, total: 1024 * 1024 } })
    throw new Error('下载连接中断')
  }, async callback => {
    handler = callback
    return () => { cleanupCount += 1 }
  })
  await action()
  await action()
  assert.equal(state.status, 'error')
  assert.equal(state.message, '下载连接中断')
  assert.equal(cleanupCount, 1)
  await action()
  assert.equal(state.status, 'available')
  assert.equal(state.progress.percent, 0)
})

test('进度订阅失败时不静默开始无进度的安装，并可重试检查', async () => {
  const state = { status: 'idle', message: '' }
  const calls = []
  const action = createPortableUpdater(state, async command => {
    calls.push(command)
    return available
  }, async () => { throw new Error('无法监听更新进度') })
  await action()
  await action()
  assert.equal(state.status, 'error')
  assert.equal(state.message, '无法监听更新进度')
  assert.deepEqual(calls, ['check_portable_update'])
  await action()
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
