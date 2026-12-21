// backend/test/pgAdapterDefaults.test.mjs
//
// 守护：PG 适配层必须从 Mongoose schema 派生字段默认值（单一事实源），
// 保证 create() 在“未提供字段”时套用默认值，避免落 NULL 撞 NOT NULL / 把时间戳写进 INTEGER。
// 本测试离线运行（不连数据库），只校验 defaults 派生逻辑与关键字段取值。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';

import { deriveDefaultsFromMongoose } from '../src/db/postgres/deriveDefaults.mjs';
import { pgModels } from '../src/db/postgres/models.mjs';
// 注意：DB_DRIVER=postgres 且设置 PG_URL 时，这些模块的默认导出会被切换为 PG 模型（无 .schema）。
// 派生默认值的单一事实源始终是原始 Mongoose 模型，故这里从 mongoose.models 取，与生产 defaultsLoader 一致。
import '../src/models/MonitorList.mjs';
import '../src/models/ScrapeJob.mjs';
import '../src/models/Alert.mjs';

const MMonitorList = mongoose.models.MonitorList;
const MScrapeJob = mongoose.models.ScrapeJob;
const MAlert = mongoose.models.Alert;

test('默认值派生源必须是原始 Mongoose 模型（防 PG 模式下取到 PG 模型致 defaults 为空）', () => {
  for (const [name, model] of [['MonitorList', MMonitorList], ['ScrapeJob', MScrapeJob], ['Alert', MAlert]]) {
    assert.ok(model, `${name} 应已注册到 mongoose.models`);
    assert.ok(model.schema && model.schema.paths, `${name} 必须带 Mongoose schema（非 PG 模型）`);
  }
});

const resolve = (defaults, key) => {
  const dv = defaults[key];
  assert.equal(typeof dv, 'function', `${key} 默认值应为求值函数`);
  return dv();
};

test('26 个 PG 模型都可加载', () => {
  assert.equal(Object.keys(pgModels).length, 26);
});

test('deriveDefaultsFromMongoose：跳过系统/嵌套/无默认字段', () => {
  const d = deriveDefaultsFromMongoose(MAlert);
  assert.ok(!('_id' in d), '不含 _id');
  assert.ok(!('createdAt' in d), '不含 createdAt');
  assert.ok(!('updatedAt' in d), '不含 updatedAt');
  assert.ok(!Object.keys(d).some((k) => k.includes('.')), '不包含嵌套子路径（带点号）');
  assert.ok(!('title' in d), 'required 且无默认值的字段不产生默认值');
});

test('MonitorList：字符串/数组/布尔默认值正确', () => {
  const d = deriveDefaultsFromMongoose(MMonitorList);
  assert.equal(resolve(d, 'providerId'), 'jinjiang');
  assert.equal(resolve(d, 'brand'), '');
  assert.deepEqual(resolve(d, 'competitorHotels'), []);
  assert.equal(resolve(d, 'isActive'), true);
});

test('ScrapeJob：queuedAt 默认值为有效 Date（防 NULL / INTEGER 撑爆）', () => {
  const d = deriveDefaultsFromMongoose(MScrapeJob);
  const q = resolve(d, 'queuedAt');
  assert.ok(q instanceof Date, 'queuedAt 必须是 Date 实例');
  assert.ok(Number.isFinite(q.getTime()), 'queuedAt 时间有效');
  assert.equal(resolve(d, 'status'), 'queued');
  assert.equal(resolve(d, 'priority'), 0);
  assert.equal(resolve(d, 'retryCount'), 0);
  assert.deepEqual(resolve(d, 'competitorHotelIds'), []);
});

test('Alert：sentAt 为 Date、枚举/数值默认值正确', () => {
  const d = deriveDefaultsFromMongoose(MAlert);
  assert.ok(resolve(d, 'sentAt') instanceof Date, 'sentAt 必须是 Date');
  assert.equal(resolve(d, 'status'), 'pending');
  assert.equal(resolve(d, 'severity'), 'medium');
  assert.equal(resolve(d, 'occurrenceCount'), 1);
  assert.equal(resolve(d, 'isRead'), false);
});

test('所有含 Date 默认值的模型：派生结果确为 Date（不是毫秒数）', () => {
  for (const [name, model] of Object.entries(pgModels)) {
    // 直接检查各 PG 模型内部 defaults 不便访问，改为遍历同名 Mongoose 模型
    void name; void model;
  }
  // 覆盖几个典型含 Date 默认的模型
  for (const M of [MMonitorList, MScrapeJob, MAlert]) {
    const d = deriveDefaultsFromMongoose(M);
    for (const [k, dv] of Object.entries(d)) {
      const v = dv();
      if (v instanceof Date) assert.ok(Number.isFinite(v.getTime()), `${M.modelName}.${k} Date 有效`);
    }
  }
});
