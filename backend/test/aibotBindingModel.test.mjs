import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';

import AibotBinding from '../src/models/AibotBinding.mjs';
import { generateBindingCode, normalizeBindingCode, hashBindingCode, isBindingCodeValid, isBindingCodeExpired, BINDING_CODE_TTL_MS } from '../src/aibot/bindingCode.mjs';
import { connectTestDb, disconnectTestDb, resetTables, rawMongooseModel } from '../test-support/db.mjs';

const BindingSchema = rawMongooseModel('AibotBinding');

describe('AibotBinding 模型(群绑定:一店一群)', () => {
  it('schema 含核心字段:userId/hotelId/botRef/chatid/status/webhookKey', () => {
    const paths = Object.keys(BindingSchema.schema.paths);
    for (const f of ['userId', 'hotelId', 'hotelName', 'botRef', 'chatid', 'status', 'chatSelectedAt', 'webhookKey', 'bindingCodeHash', 'bindingCodeExpireAt', 'activatedAt', 'lastMsgAt', 'lastError']) {
      assert.ok(paths.includes(f), `缺少字段 ${f}`);
    }
  });

  it('机器人凭证不落在绑定上(botId/botSecret 已上提到 AibotBot)', () => {
    const paths = Object.keys(BindingSchema.schema.paths);
    assert.ok(!paths.includes('botId'), '绑定不应再持有 botId');
    assert.ok(!paths.includes('botSecret'), '绑定不应再持有 botSecret');
  });

  it('status 枚举: pending | active | invalid', () => {
    const enumVals = BindingSchema.schema.paths.status.enumValues;
    assert.deepEqual(enumVals.sort(), ['active', 'invalid', 'pending']);
  });

  it('索引设计:一店一群(组合唯一) + 一群多店(chatid 非唯一)', () => {
    const idx = BindingSchema.schema.indexes();
    const combo = idx.find((i) => JSON.stringify(i[0]) === '{"userId":1,"hotelId":1}' && i[1]?.unique === true);
    assert.ok(combo, 'userId+hotelId 组合唯一索引缺失(一店一群的反向约束)');
    // chatid 必须存在索引(群内一次取全部 active 绑定),且绝不能再是唯一
    const chatidIdx = idx.find((i) => i[0]?.chatid === 1);
    assert.ok(chatidIdx, 'chatid 索引缺失');
    assert.notEqual(chatidIdx[1]?.unique, true, 'chatid 不能唯一:一个群要允许绑定多家门店');
    assert.equal(chatidIdx[0]?.status, 1, 'chatid 索引应带 status 以便只取 active');
  });

  it('chatSelectedAt 字段存在(一群多店的「当前门店」判定依据)', () => {
    assert.ok(BindingSchema.schema.path('chatSelectedAt'), '缺少 chatSelectedAt');
    assert.equal(BindingSchema.schema.path('chatSelectedAt').instance, 'Date');
  });

  it('webhookKey 默认查询不吐密文(select:false 行为)', async () => {
    await connectTestDb();
    try {
      await resetTables(['aibot_bindings']);
      const doc = await AibotBinding.create({
        userId: new mongoose.Types.ObjectId(),
        hotelId: `HOTEL-SEL-${Date.now()}`,
        botRef: new mongoose.Types.ObjectId(),
        webhookKey: 'WEBHOOK-PLAIN-KEY',
      });
      const found = await AibotBinding.findOne({ _id: doc._id });
      assert.equal(found.webhookKey, undefined, '默认查询不得返回 webhookKey');
      const explicit = await AibotBinding.findOne({ _id: doc._id }).select('+webhookKey');
      assert.equal(explicit.webhookKey, 'WEBHOOK-PLAIN-KEY');
      await doc.deleteOne();
    } finally {
      await disconnectTestDb();
    }
  });

  it('isPushable:仅 active 且有 chatid 为真', () => {
    const mk = (status, chatid) => new BindingSchema({ status, chatid });
    assert.equal(mk('active', 'CHAT-1').isPushable(), true);
    assert.equal(mk('active', '').isPushable(), false);
    assert.equal(mk('pending', 'CHAT-1').isPushable(), false);
  });
});

describe('绑定口令 bindingCode', () => {
  it('generateBindingCode 生成 HR-XXXX 形态:6 位大写字母数字,易口播', () => {
    for (let i = 0; i < 20; i++) {
      const code = generateBindingCode();
      assert.match(code, /^HR-[A-Z0-9]{6}$/);
    }
  });

  it('normalizeBindingCode:容忍小写/空格/缺前缀,统一归一化', () => {
    assert.equal(normalizeBindingCode('hr-ab12cd'), 'HR-AB12CD');
    assert.equal(normalizeBindingCode(' AB12CD '), 'HR-AB12CD');
    assert.equal(normalizeBindingCode('hr-ab 12cd'), 'HR-AB12CD');
  });

  it('normalizeBindingCode:非法输入返回 null', () => {
    assert.equal(normalizeBindingCode(''), null);
    assert.equal(normalizeBindingCode('hr-abc'), null);
    assert.equal(normalizeBindingCode('hr-ABCDEFG'), null);
    assert.equal(normalizeBindingCode('随便说'), null);
  });

  it('hashBindingCode:确定性与非明文(isBindingCodeValid 校验链的基础)', () => {
    const code = 'HR-TEST99';
    assert.equal(hashBindingCode(code), hashBindingCode(code), '哈希必须确定');
    assert.notEqual(hashBindingCode(code), code, '不得明文存储口令');
    assert.equal(hashBindingCode(''), hashBindingCode(''), '空输入也有稳定哈希');
  });

  it('isBindingCodeValid:匹配+未过期 → true;过期/不匹配/无口令 → false', () => {
    const code = 'HR-TEST99';
    const hash = hashBindingCode(code);
    const fresh = { bindingCodeHash: hash, bindingCodeExpireAt: new Date(Date.now() + BINDING_CODE_TTL_MS) };
    const expired = { bindingCodeHash: hash, bindingCodeExpireAt: new Date(Date.now() - 1000) };
    const wrong = { bindingCodeHash: hashBindingCode('HR-WRONG1'), bindingCodeExpireAt: new Date(Date.now() + BINDING_CODE_TTL_MS) };
    assert.equal(isBindingCodeValid(fresh, code), true);
    assert.equal(isBindingCodeValid(expired, code), false, '过期口令拒绝');
    assert.equal(isBindingCodeValid(wrong, code), false, '口令不匹配拒绝');
    assert.equal(isBindingCodeValid(null, code), false, '无绑定记录拒绝');
    assert.equal(isBindingCodeValid({ bindingCodeHash: '', bindingCodeExpireAt: null }, code), false, '未生成口令拒绝');
  });

  it('isBindingCodeExpired:过期判定基于 bindingCodeExpireAt', () => {
    assert.equal(isBindingCodeExpired({ bindingCodeExpireAt: new Date(Date.now() - 1000) }), true);
    assert.equal(isBindingCodeExpired({ bindingCodeExpireAt: new Date(Date.now() + 60_000) }), false);
    assert.equal(isBindingCodeExpired({ bindingCodeExpireAt: null }), true, '无过期时间视为过期(不可用)');
  });
});
