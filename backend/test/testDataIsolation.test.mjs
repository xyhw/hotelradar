import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');

// 测试数据污染治理：api-smoke 曾连生产库泄漏 test-openid/TEST-HOTEL/HZTEST 数据，
// 残留监控被调度采集 empty_room_list 三连触发华住通道冷却，误伤真实酒店采集。
// 详见 docs/superpowers/specs/2026-09-26-test-data-pollution-cleanup-design.md

describe('api smoke test isolation', () => {
  test('api-smoke uses dedicated test database with clean reset', () => {
    const src = read('../test/api-smoke.test.mjs');
    // 必须默认连独立测试库（hotelradar_test），绝不连生产库
    assert.ok(src.includes('hotelradar_test'), 'MONGODB_URI 默认必须是独立测试库 hotelradar_test');
    assert.ok(!src.includes("|| 'mongodb://127.0.0.1:27018/hotelradar'"), '不得回退生产库 URI');
    assert.ok(
      src.includes('resetAllTables') || src.includes('dropDatabase'),
      '测试前后必须清空测试库（PG/Mongo 双驱动幂等清场）',
    );
  });

  test('api-smoke plan test cleans up monitors and users it creates', () => {
    const src = read('../test/api-smoke.test.mjs');
    // plan 测试注册 case_* 用户并添加监控，必须自带清理（删除 -1/-2 监控与注册用户）
    const planIdx = src.indexOf("plan definition changes");
    assert.ok(planIdx > 0, 'plan 测试存在');
    const planBlock = src.slice(planIdx, src.indexOf("test('teardown", planIdx));
    assert.ok(planBlock.includes('DELETE'), 'plan 测试结束前必须删除其创建的监控');
  });
});

describe('scheduler test hotel guard', () => {
  test('scheduler and queue skip test hotel ids', () => {
    const schedSrc = read('../src/services/scheduler.mjs');
    // 调度器通过 isTestHotel() 过滤测试酒店（其内部即 TEST_HOTEL_ID_PATTERN）；
    // 断言任一存在即可：函数调用是过滤逻辑存在的事实，字面量是直接引用。
    assert.ok(schedSrc.includes('isTestHotel') || schedSrc.includes('TEST_HOTEL_ID_PATTERN') || schedSrc.includes('TEST-HOTEL'), '调度器必须跳过测试形态 hotelId');
    const queueSrc = read('../src/services/scrapeQueue.mjs');
    assert.ok(queueSrc.includes('TEST_HOTEL_ID_PATTERN') || queueSrc.includes('TEST-HOTEL'), '队列入队/消费侧同样跳过（双保险）');
  });

  test('empty room list does not trigger channel cooldown', () => {
    const src = read('../src/lib/scraper.mjs');
    // 空房型是酒店维度问题（假 ID/真没房），不是通道问题——不得计入通道冷却，
    // 否则个别酒店毒化整条通道（本次事故放大器）
    const markIdx = src.indexOf('_markChannelFailure(name, error)');
    assert.ok(markIdx > 0, '_markChannelFailure 存在');
    const markBlock = src.slice(markIdx, markIdx + 1200);
    assert.ok(
      markBlock.includes("kind === 'empty'") || markBlock.includes('EMPTY_ROOM_LIST'),
      '空房型错误须提前返回（不递增连续失败、不进冷却）'
    );
  });
});
