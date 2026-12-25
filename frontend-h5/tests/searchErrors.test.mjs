// frontend-h5/tests/searchErrors.test.mjs
// 守护：搜索无结果且后端返回 errors 时，Search.vue 必须把首个错误（去掉 [xxx] 前缀）
// 通过 toast 明确提示用户；hotels.ts 必须透传 errors 字段。
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const search = readFileSync(new URL('../src/pages/Search.vue', import.meta.url), 'utf8')
const service = readFileSync(new URL('../src/services/hotels.ts', import.meta.url), 'utf8')

describe('search errors surfaced to user', () => {
  it('hotels.ts search 透传后端 errors 字段', () => {
    assert.ok(service.includes('errors: Array.isArray(res.data?.errors)'))
  })

  it('Search.vue 记录 errors 并在无结果时提示首条（去除 [xxx] 前缀）', () => {
    assert.ok(search.includes('searchErrors.value = response.errors || []'))
    assert.ok(search.includes('if (!response.results.length && searchErrors.value.length)'))
    assert.ok(search.includes('searchErrors.value[0].replace('))
  })

  it('添加酒店按钮有 loading 与防重复提交，成功后按落库 hotelId 刷新状态', () => {
    assert.ok(search.includes(':loading="addingId === itemKey(item)"'))
    assert.ok(search.includes(':disabled="Boolean(addingId)"'))
    assert.ok(search.includes('if (addingId.value) return'))
    assert.ok(search.includes('res?.item?.hotelId || payload.hotelId'))
  })
})
