import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import AibotBot from '../src/models/AibotBot.mjs';
import { connectTestDb, disconnectTestDb, resetTables, rawMongooseModel, ensureUniqueIndexes } from '../test-support/db.mjs';
import mongoose from 'mongoose';
const oid = () => new mongoose.Types.ObjectId().toString();

// 专属测试库:避免与共享库 hotelradar_test(其他文件会 dropDatabase)互相踩踏

describe('AibotBot 模型(集团级机器人凭证)', () => {
  it('schema 含核心字段:userId/botId/botSecret/label/shareLink/shared/status', () => {
    // PG 模式下默认导出是 PG 模型（无 .schema），schema 形状断言用原始 Mongoose 模型
    const paths = Object.keys(rawMongooseModel('AibotBot').schema.paths);
    for (const f of ['userId', 'botId', 'botSecret', 'label', 'shareLink', 'shared', 'status', 'lastConnectedAt', 'lastError']) {
      assert.ok(paths.includes(f), `缺少字段 ${f}`);
    }
    const M = rawMongooseModel('AibotBot');
    assert.equal(M.schema.paths.shared.options.default, false, 'shared 默认 false');
    assert.equal(M.schema.paths.label.isRequired, true, 'label 必填:群告警互动提示依赖系统内机器人名');
  });

  it('status 枚举: active | invalid', () => {
    const enumVals = rawMongooseModel('AibotBot').schema.paths.status.enumValues;
    assert.deepEqual(enumVals.sort(), ['active', 'invalid']);
  });

  it('唯一索引:botId 全局唯一(同一凭证全系统只登记一条,防双连接互踢)', () => {
    const idx = rawMongooseModel('AibotBot').schema.indexes();
    const combo = idx.find((i) => JSON.stringify(i[0]) === '{"botId":1}' && i[1]?.unique === true);
    assert.ok(combo, 'botId 全局唯一索引缺失');
    const legacy = idx.find((i) => JSON.stringify(i[0]) === '{"userId":1,"botId":1}' && i[1]?.unique === true);
    assert.ok(!legacy, '旧的 userId+botId 组合唯一索引应已移除');
  });

  it('botSecret 默认查询不吐密文;显式 select 可取', async () => {
    await connectTestDb();
    try {
      await resetTables(['aibot_bots', 'users']);
      const doc = await AibotBot.create({
        userId: oid(),
        botId: `bot-sec-${Date.now()}`,
        botSecret: 'SECRET-PLAIN-TEXT',
        label: '密文查询测试机',
      });
      const found = await AibotBot.findOne({ _id: doc._id });
      assert.equal(found.botSecret, undefined, '默认查询不得返回 botSecret');
      const explicit = await AibotBot.findOne({ _id: doc._id }).select('+botSecret');
      assert.equal(explicit.botSecret, 'SECRET-PLAIN-TEXT');
      assert.equal(explicit.isUsable(), true, 'active 机器人可用');
      await doc.deleteOne();
    } finally {
      await disconnectTestDb();
    }
  });

  it('同 botId 重复登记被全局唯一索引拒绝(含跨账号场景)', async () => {
    await connectTestDb();
    const userId = oid();
    const botId = `bot-dup-${Date.now()}`;
    try {
      await resetTables(['aibot_bots', 'users']);
      // 唯一索引保证：PG 用 syncPgIndexes，Mongo 用 syncIndexes（含 dropDatabase 后重建）
      await ensureUniqueIndexes(['AibotBot']);
      await AibotBot.create({ userId, botId, botSecret: 's1', label: '唯一索引测试机A' });
      await assert.rejects(
        () => AibotBot.create({ userId, botId, botSecret: 's2', label: '唯一索引测试机B' }),
        /duplicate key|E11000|unique|重复键/i,
        '同账号重复登记必须被拒绝',
      );
      // 跨账号同 botId 也必须拒绝:两账号同凭证会在 daemon 建两条长连接互踢
      await assert.rejects(
        () => AibotBot.create({ userId: oid(), botId, botSecret: 's3', label: '唯一索引测试机C' }),
        /duplicate key|E11000|unique|重复键/i,
        '跨账号同 botId 重复登记必须被拒绝',
      );
      // shared 标记可写入
      const sharedBot = await AibotBot.create({
        userId: oid(),
        botId: `bot-shared-${Date.now()}`,
        botSecret: 's4',
        label: '共享标记测试机',
        shared: true,
      });
      assert.equal(sharedBot.shared, true, 'shared 标记应可写入');
      await sharedBot.deleteOne();
    } finally {
      await AibotBot.deleteMany({ botId });
      await disconnectTestDb();
    }
  });
});
