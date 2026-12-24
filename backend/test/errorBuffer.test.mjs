import { test } from 'node:test';
import assert from 'node:assert/strict';
import { recordError, analyzeErrors, getErrorBufferSize } from '../src/utils/errorBuffer.mjs';

test('recordError + analyzeErrors 归类与聚类', () => {
  const before = getErrorBufferSize();
  recordError('http', Object.assign(new Error('数据库连接超时 ETIMEDOUT 12345'), { stack: 'x' }), { method: 'GET', path: '/api/x', status: 500 });
  recordError('http', new Error('数据库连接超时 ETIMEDOUT 99999'), { method: 'GET', path: '/api/x', status: 500 });
  recordError('unhandledRejection', 'fetch failed: ECONNREFUSED');
  const r = analyzeErrors({ limit: 50 });
  assert.ok(r.total >= 3);
  assert.equal(r.byType.timeout >= 2, true, '超时类应被识别');
  assert.equal(r.byType['http-fetch'] >= 1 || r.byType.network >= 1, true, 'fetch 失败应被识别');
  assert.ok(r.top.length >= 1);
  assert.ok(getErrorBufferSize() >= before + 3);
});

test('analyzeErrors source 过滤', () => {
  recordError('customA', 'boom A');
  const r = analyzeErrors({ source: 'customA' });
  assert.ok(r.recent.some((e) => e.source === 'customA'));
  assert.ok(r.recent.every((e) => e.source === 'customA'));
});
