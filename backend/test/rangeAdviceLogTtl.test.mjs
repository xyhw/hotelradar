// RangeAdviceLog 90 天 TTL 守护（2026-11-08 用户拍板）
//
// 背景：AI 大盘建议的运行流水（每次生成尝试一条：成功/回退/报错/缓存命中），
// 只有管理后台读近期数据，超 90 天无读者。不设 TTL 则无限增长
//（实测 856 条/天，一年 31 万条 + 后台 count 越来越慢）。
// 用户拍板：3 个月前的自动删除，节省空间，用户侧零影响（建议内容在 ScrapeRecord，不受影响）。
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { rawMongooseModel } from '../test-support/db.mjs';

describe('RangeAdviceLog 90 天自动清理（TTL）', () => {
  it('createdAt 上必须挂 90 天 TTL 索引', async () => {
    await import('../src/models/RangeAdviceLog.mjs');
    const M = rawMongooseModel('RangeAdviceLog');
    const ttl = M.schema.indexes().find(([, opts]) => opts && opts.expireAfterSeconds != null);
    assert.ok(ttl, '必须定义 TTL 索引，否则流水无限增长');
    const [keys, opts] = ttl;
    assert.deepEqual(keys, { createdAt: 1 }, 'TTL 应挂在 createdAt 上');
    assert.equal(opts.expireAfterSeconds, 90 * 86400, 'TTL 应为 90 天');
  });
});
