// backend/test/alertDeduplication.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import dayjs from 'dayjs';
import Alert from '../src/models/Alert.mjs';
import { recordOrAggregateAlert, archiveExpiredAlerts } from '../src/services/alertService.mjs';
import { connectTestDb, disconnectTestDb, resetTables, rawMongooseModel } from '../test-support/db.mjs';

const oid = () => new mongoose.Types.ObjectId().toString();
const AlertSchema = rawMongooseModel('Alert');

test.before(async () => {
  await connectTestDb();
  await resetTables(['alerts']);
});

test.after(async () => {
  await resetTables(['alerts']);
  await disconnectTestDb();
});

test('P0-A: 同规则不同竞对各自独立条目（不张冠李戴），同竞对同日聚合', async () => {
  const userId = oid();
  const hotelId = 'TEST_COMP_H';
  const ruleId = oid();

  await Alert.deleteMany({ userId, hotelId });

  // 竞对 A 首次触发：创建
  const rA1 = await recordOrAggregateAlert({
    userId, hotelId, hotelName: '本店', type: 'competitor_opportunity', ruleId,
    ruleName: '竞对价低于我', title: '本店 · 竞对价低于我', detail: '竞对A ¥199 低于你',
    basis: { metric: 'competitor_price_below_mine', competitorHotelId: 'COMP_A', competitorName: '竞对A', roomName: '大床' },
  });
  assert.equal(rA1.isNew, true);

  // 竞对 B 同日触发：必须独立建条，不得覆盖 A 的明细，isNew=true（触发 B 的推送）
  const rB1 = await recordOrAggregateAlert({
    userId, hotelId, hotelName: '本店', type: 'competitor_opportunity', ruleId,
    ruleName: '竞对价低于我', title: '本店 · 竞对价低于我', detail: '竞对B ¥189 低于你',
    basis: { metric: 'competitor_price_below_mine', competitorHotelId: 'COMP_B', competitorName: '竞对B', roomName: '双床' },
  });
  assert.equal(rB1.isNew, true, '不同竞对同日同规则必须各自建条（触发推送）');
  assert.ok(String(rB1.alert._id) !== String(rA1.alert._id), '必须产生不同的告警行');

  // 竞对 A 同日再次触发：聚合回 A 的条目，occurrenceCount 累积，明细刷新为 A 的最新
  const rA2 = await recordOrAggregateAlert({
    userId, hotelId, hotelName: '本店', type: 'competitor_opportunity', ruleId,
    ruleName: '竞对价低于我', title: '本店 · 竞对价低于我', detail: '竞对A ¥188 低于你（再次）',
    basis: { metric: 'competitor_price_below_mine', competitorHotelId: 'COMP_A', competitorName: '竞对A', roomName: '大床' },
  });
  assert.equal(rA2.isNew, false);
  assert.equal(String(rA2.alert._id), String(rA1.alert._id));
  assert.equal(rA2.alert.occurrenceCount, 2);
  assert.equal(rA2.alert.detail, '竞对A ¥188 低于你（再次）', '聚合后明细应刷新为同竞对最新');

  // 校验当日共有 2 条竞对告警（A/B 各自一条），而不是被错误合并为 1 条
  const totalComp = await Alert.countDocuments({ userId, hotelId, ruleId, status: 'pending' });
  assert.equal(totalComp, 2, '不同竞对应各自建条，不应张冠李戴');

  await Alert.deleteMany({ userId, hotelId });
});

test('P0-A: 无竞对维度告警不会误匹同规则的竞对告警行', async () => {
  const userId = oid();
  const hotelId = 'TEST_METRIC_H';
  const ruleId = oid();
  await Alert.deleteMany({ userId, hotelId });

  // 先造一条带竞对维度的告警（同日、同规则）
  await recordOrAggregateAlert({
    userId, hotelId, hotelName: '本店', type: 'competitor_opportunity', ruleId,
    ruleName: '竞对规则', title: '本店 · 竞对规则', detail: '竞对X已建条',
    basis: { metric: 'competitor_price_below_mine', competitorHotelId: 'COMP_X' },
  });

  // 无竞对维度的指标告警（basis 中无 competitorHotelId）：必须新建，不得误合到 COMP_X 条
  const metric1 = await recordOrAggregateAlert({
    userId, hotelId, hotelName: '本店', type: 'stock_low', ruleId,
    ruleName: '指标规则', title: '本店 · 指标规则', detail: '不包括竞对维度',
    basis: { metric: 'min_stock', value: 3 },
  });
  assert.equal(metric1.isNew, true, '指标类告警不得误匹竞对告警行');

  // 同日再次指标告警：本应按无竞对维度聚合（occurrenceCount+1）
  const metric2 = await recordOrAggregateAlert({
    userId, hotelId, hotelName: '本店', type: 'stock_low', ruleId,
    ruleName: '指标规则', title: '本店 · 指标规则', detail: '再次触发',
    basis: { metric: 'min_stock', value: 2 },
  });
  assert.equal(metric2.isNew, false);
  assert.equal(String(metric2.alert._id), String(metric1.alert._id));
  assert.equal(metric2.alert.occurrenceCount, 2);

  await Alert.deleteMany({ userId, hotelId });
});

test('Alert model accepts occurrenceCount and timestamp fields', () => {
  const alert = new AlertSchema({
    userId: oid(),
    hotelId: 'TEST_H1',
    type: 'stock_low',
    title: '测试预警',
    occurrenceCount: 5,
    firstSeenAt: new Date(),
    lastSeenAt: new Date(),
    status: 'pending',
  });
  assert.equal(alert.occurrenceCount, 5);
  assert.ok(alert.firstSeenAt);
  assert.ok(alert.lastSeenAt);
});

test('recordOrAggregateAlert increments occurrenceCount when same rule fires in same day', async () => {
  const userId = oid();
  const hotelId = 'TEST_H2';
  const ruleId = oid();

  await Alert.deleteMany({ userId, hotelId });

  // 第一次触发：创建新告警
  const res1 = await recordOrAggregateAlert({
    userId,
    hotelId,
    hotelName: '测试酒店',
    type: 'stock_low',
    ruleId,
    ruleName: '库存紧张',
    title: '测试酒店 · 库存紧张',
    detail: '第一次触发',
    severity: 'medium',
  });
  assert.equal(res1.isNew, true);
  assert.equal(res1.alert.occurrenceCount, 1);

  // 第二次触发（同日）：累加计数，不新建
  const res2 = await recordOrAggregateAlert({
    userId,
    hotelId,
    hotelName: '测试酒店',
    type: 'stock_low',
    ruleId,
    ruleName: '库存紧张',
    title: '测试酒店 · 库存紧张',
    detail: '第二次触发',
    severity: 'medium',
  });
  assert.equal(res2.isNew, false);
  assert.equal(res2.alert._id.toString(), res1.alert._id.toString());
  assert.equal(res2.alert.occurrenceCount, 2);
  assert.equal(res2.alert.detail, '第二次触发');

  // 清理
  await Alert.deleteMany({ userId, hotelId });
});

test('archiveExpiredAlerts updates pending alerts older than 7 days to expired', async () => {
  const userId = oid();
  const hotelId = 'TEST_H3';

  await Alert.deleteMany({ userId, hotelId });

  // 创建一个 8 天前的 pending 告警
  const eightDaysAgo = dayjs().subtract(8, 'day').toDate();
  await Alert.create({
    userId,
    hotelId,
    type: 'stock_low',
    title: '过期告警',
    status: 'pending',
    sentAt: eightDaysAgo,
    createdAt: eightDaysAgo,
  });

  // 创建一个今天的 pending 告警
  await Alert.create({
    userId,
    hotelId,
    type: 'stock_low',
    title: '新鲜告警',
    status: 'pending',
    sentAt: new Date(),
  });

  const archivedCount = await archiveExpiredAlerts({ days: 7, userId });
  assert.equal(archivedCount, 1, '应恰好归档 1 条超 7 天的告警');

  const remainingPending = await Alert.countDocuments({ userId, hotelId, status: 'pending' });
  assert.equal(remainingPending, 1, '今天的告警应依然保持 pending');

  const expiredCount = await Alert.countDocuments({ userId, hotelId, status: 'expired' });
  assert.equal(expiredCount, 1, '老告警应流转为 expired');

  // 清理
  await Alert.deleteMany({ userId, hotelId });
});
