// frontend-h5/tests/v2Compare.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8')

test('monitor service exposes compare APIs', () => {
  const src = read('../src/services/monitor.ts')
  assert.ok(src.includes('/api/monitor/compare/'), '缺少 compare 接口封装')
  assert.ok(src.includes('getCompare'), '缺少 getCompare')
  assert.ok(src.includes('getCompetitorCompare'), '缺少 getCompetitorCompare')
})

test('CompetitorHub renders matrix and events from compare API', () => {
  const src = read('../src/pages/CompetitorHub.vue')
  assert.ok(src.includes('getCompare'), '应调用 getCompare')
  assert.ok(src.includes('CompetitorMatrix'), '应渲染矩阵组件')
  assert.ok(src.includes('CompetitorEvents'), '应渲染动态流组件')
  assert.ok(!src.includes('M2 上线'), '占位文案应移除')
  assert.ok(src.includes('hasConfiguredCompetitors'), '已配置竞对但未采集时应区分空态文案')
  assert.ok(src.includes('竞争圈已配置，等待采集数据'), '应提示等待首次采集而不是误称无对标酒店')
})

test('CompetitorDetail renders series, rooms and room compare', () => {
  const src = read('../src/pages/CompetitorDetail.vue')
  assert.ok(src.includes('getCompetitorCompare'), '应调用下钻接口')
  assert.ok(src.includes('roomCompare'), '应渲染逐房型对标')
  assert.ok(src.includes('series'), '应渲染历史序列')
  assert.ok(!src.includes('添加此酒店到监控'), '硬边界：不得出现添加到监控入口')
})

test('router points competitor detail to real component', () => {
  const src = read('../src/router/index.ts')
  assert.ok(src.includes('CompetitorDetail.vue'), '占位路由应切换到真实组件')
})
