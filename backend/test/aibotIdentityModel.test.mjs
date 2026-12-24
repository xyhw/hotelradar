// AibotIdentity 模型:人 ↔ 企微身份映射。唯一索引确保同一机器人下一个人的 active 身份唯一。
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import AibotIdentity from '../src/models/AibotIdentity.mjs';
import { connectTestDb, disconnectTestDb, resetTables, ensureUniqueIndexes } from '../test-support/db.mjs';

const oid = () => new mongoose.Types.ObjectId().toString();

describe('AibotIdentity 模型', () => {
  before(async () => {
    await connectTestDb();
    await resetTables(['aibot_identities']);
    await ensureUniqueIndexes(['AibotIdentity']);
  });
  after(async () => {
    await resetTables(['aibot_identities']);
    await disconnectTestDb();
  });

  it('创建 pending 身份，默认字段正确', async () => {
    const doc = await AibotIdentity.create({
      userId: oid(),
      botRef: oid(),
      wecomUserid: 'zhangsan',
    });
    assert.equal(doc.status, 'pending');
    assert.equal(doc.identityCodeHash, '');
    assert.equal(doc.identityCodeExpireAt, null);
    assert.equal(doc.label, '');
  });

  it('同一机器人下同一 wecomUserid 的 active 身份不可重复(条件唯一索引)', async () => {
    const botRef = oid();
    await AibotIdentity.create({ userId: oid(), botRef, wecomUserid: 'dup', status: 'active' });
    await assert.rejects(
      () => AibotIdentity.create({ userId: oid(), botRef, wecomUserid: 'dup', status: 'active' }),
      (err) => err.code === 11000 || err.code === '23505',
    );
  });

  it('不同机器人下同一 wecomUserid 的 active 身份可共存(跨机器人隔离)', async () => {
    // 两条都置 active,确保真的受唯一索引约束,以验证隔离维度是 botRef
    const a = await AibotIdentity.create({
      userId: oid(),
      botRef: oid(),
      wecomUserid: 'shared-id',
      status: 'active',
    });
    const b = await AibotIdentity.create({
      userId: oid(),
      botRef: oid(),
      wecomUserid: 'shared-id',
      status: 'active',
    });
    assert.notEqual(String(a._id), String(b._id));
  });

  it('多个 pending 身份(wecomUserid 为空串)可共存', async () => {
    const botRef = oid();
    const a = await AibotIdentity.create({ userId: oid(), botRef, wecomUserid: '' });
    const b = await AibotIdentity.create({ userId: oid(), botRef, wecomUserid: '' });
    assert.notEqual(String(a._id), String(b._id));
  });

  it('isActive 按 status 判定', async () => {
    const pending = await AibotIdentity.create({
      userId: oid(),
      botRef: oid(),
      wecomUserid: 'p1',
    });
    const active = await AibotIdentity.create({
      userId: oid(),
      botRef: oid(),
      wecomUserid: 'a1',
      status: 'active',
    });
    assert.equal(pending.isActive(), false);
    assert.equal(active.isActive(), true);
  });

  it('飞书平台身份：创建与默认值正确', async () => {
    const doc = await AibotIdentity.create({
      userId: oid(),
      platform: 'feishu',
      feishuAppRef: oid(),
      feishuOpenId: 'ou_123456',
      feishuUnionId: 'on_abcdef',
      feishuTenantKey: 't_key_1',
    });
    assert.equal(doc.platform, 'feishu');
    assert.equal(doc.status, 'pending');
    assert.equal(doc.feishuOpenId, 'ou_123456');
    assert.equal(doc.feishuUnionId, 'on_abcdef');
    assert.equal(doc.feishuTenantKey, 't_key_1');
    assert.ok(doc.botRef == null, '飞书身份不应绑定企微机器人');
  });

  it('飞书平台身份：同一 feishuAppRef 下同一 feishuOpenId 的 active 身份唯一', async () => {
    const feishuAppRef = oid();
    await AibotIdentity.create({
      userId: oid(),
      platform: 'feishu',
      feishuAppRef,
      feishuOpenId: 'ou_dup',
      status: 'active',
    });
    await assert.rejects(
      () => AibotIdentity.create({
        userId: oid(),
        platform: 'feishu',
        feishuAppRef,
        feishuOpenId: 'ou_dup',
        status: 'active',
      }),
      (err) => err.code === 11000 || err.code === '23505',
    );
  });

  it('飞书与企微 active 身份互不冲突，同用户可双平台并存', async () => {
    const userId = oid();
    const wecomDoc = await AibotIdentity.create({
      userId,
      platform: 'wecom',
      botRef: oid(),
      wecomUserid: 'shared_uname',
      status: 'active',
    });
    const feishuDoc = await AibotIdentity.create({
      userId,
      platform: 'feishu',
      feishuAppRef: oid(),
      feishuOpenId: 'ou_shared_uname',
      status: 'active',
    });
    assert.notEqual(String(wecomDoc._id), String(feishuDoc._id));
    assert.equal(wecomDoc.platform, 'wecom');
    assert.equal(feishuDoc.platform, 'feishu');
  });
});
