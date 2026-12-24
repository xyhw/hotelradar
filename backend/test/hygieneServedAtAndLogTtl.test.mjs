// 采集健康度收尾守护（2026-11-08 用户拍板）
//
// ① 竞对 upsert 补 servedAt：主采记录已拆分 scrapedAt（真实抓取）/ servedAt（服务时间），
//   竞对快照 upsert 只写 scrapedAt，语义不一致；补齐后两套记录时间口径统一。
// ② OperationLog 90 天 TTL：该表被三个功能读近期数据——日报防重发（当日）、
//   LLM 月度配额（当月）、提醒冷却（最近几十小时）；最长功能窗口 = 当月 < 90 天，
//   故 90 天 TTL 不会误伤功能；体量 1,283 条/周，不设则一年 6.7 万条。
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { rawMongooseModel } from '../test-support/db.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const serviceSrc = readFileSync(join(__dirname, '../src/services/scrapeService.mjs'), 'utf8');

describe('① 竞对 upsert 时间口径统一', () => {
  it('竞对落库 $set 与 scrapedAt 同步写 servedAt', () => {
    // 定位竞对 upsert 块（同日 upsert 注释到 $setOnInsert 结束）
    const block = serviceSrc.match(/同日 upsert[\s\S]{0,1600}?\$setOnInsert/);
    assert.ok(block, '应能定位竞对落库块');
    assert.match(block[0], /scrapedAt:\s*new Date\(\)/, '块内应有 scrapedAt');
    assert.match(block[0], /servedAt:\s*new Date\(\)/, '块内应同步写 servedAt（与主采口径一致）');
  });
});

describe('② OperationLog 90 天 TTL', () => {
  it('createdAt 上必须挂 90 天 TTL 索引', async () => {
    await import('../src/models/OperationLog.mjs');
    const M = rawMongooseModel('OperationLog');
    const ttl = M.schema.indexes().find(([, opts]) => opts && opts.expireAfterSeconds != null);
    assert.ok(ttl, '必须定义 TTL 索引（日报/配额/冷却最长只看当月，90 天删除安全）');
    const [keys, opts] = ttl;
    assert.deepEqual(keys, { createdAt: 1 }, 'TTL 应挂在 createdAt 上');
    assert.equal(opts.expireAfterSeconds, 90 * 86400, 'TTL 应为 90 天');
  });
});
