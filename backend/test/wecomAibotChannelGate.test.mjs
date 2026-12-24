// 企微通道暂停总闸守护（2026-11-08 用户发现企微仍在发内容）
//
// 根因：后台 admin.channels 已把 wecom_webhook / wecom_aibot 都关闭，但
//   ① hotelradar-aibot 守护进程对用户聊天回复（replyWelcome/replyStream）不检查开关；
//   ② 告警私聊卡片走 sendAibotAlertCard → 桥 /push，也不检查（告警只门控了 wecom_webhook）。
// 修复：在 daemon 出站总口加一道闸——桥 /push 与聊天回复都先查
//   admin.channels.wecom_aibot.enabled；显式 false = 暂停（与 notifyChannels 注册表语义一致，
//   缺省/故障放行不扩大故障）。channel 级暂停而非删除，配置恢复即恢复发送。
import { describe, it, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import SystemConfig from '../src/models/SystemConfig.mjs';
import { connectTestDb, disconnectTestDb, resetTables } from '../test-support/db.mjs';
const __dirname = dirname(fileURLToPath(import.meta.url));

async function setChannelConfig(enabled) {
  const row = await SystemConfig.findOne({ key: 'admin.channels' }).lean();
  const value = { ...(row?.value || {}), wecom_aibot: { enabled, config: {} } };
  await SystemConfig.findOneAndUpdate(
    { key: 'admin.channels' },
    { key: 'admin.channels', value },
    { upsert: true },
  );
}

describe('① 通道闸 isWecomAibotPaused', () => {
  beforeEach(async () => {
    await connectTestDb();
    await resetTables(['system_configs']);
    const { resetWecomAibotGateMemo } = await import('../src/aibot/channelGate.mjs');
    resetWecomAibotGateMemo();
  });
  after(async () => {
    await resetTables(['system_configs']);
    await disconnectTestDb();
  });

  it('wecom_aibot 显式 false → 暂停', async () => {
    await setChannelConfig(false);
    const { isWecomAibotPaused } = await import('../src/aibot/channelGate.mjs');
    assert.equal(await isWecomAibotPaused(), true);
  });

  it('wecom_aibot 显式 true → 放行', async () => {
    await setChannelConfig(true);
    const { isWecomAibotPaused } = await import('../src/aibot/channelGate.mjs');
    assert.equal(await isWecomAibotPaused(), false);
  });

  it('配置缺失 → 放行（与注册表默认启用一致）', async () => {
    await SystemConfig.findOneAndDelete({ key: 'admin.channels' });
    const { isWecomAibotPaused, resetWecomAibotGateMemo } = await import('../src/aibot/channelGate.mjs');
    resetWecomAibotGateMemo();
    assert.equal(await isWecomAibotPaused(), false);
  });
});

describe('② 桥 /push 出站总闸', () => {
  beforeEach(async () => {
    await connectTestDb();
    await resetTables(['system_configs']);
    const { resetWecomAibotGateMemo } = await import('../src/aibot/channelGate.mjs');
    resetWecomAibotGateMemo();
  });
  after(async () => {
    await resetTables(['system_configs']);
    await disconnectTestDb();
  });

  it('暂停中：POST /push 直接拒绝（ok:false + channel_disabled），不触达连接池', async () => {
    await setChannelConfig(false);
    const { startBridge } = await import('../src/aibot/bridge.mjs');
    let sendCalled = 0;
    const pool = { get: () => ({ alive: true, sendMessage: async () => { sendCalled += 1; return { errcode: 0 }; } }) };
    const server = await startBridge({ pool, port: 0 });
    try {
      const port = server.address().port;
      const res = await fetch(`http://127.0.0.1:${port}/push`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ botId: 'b1', target: 't1', content: 'hello' }),
      });
      const data = await res.json();
      assert.equal(data.ok, false, '暂停时应拒绝发送');
      assert.equal(data.code, 'channel_disabled');
      assert.equal(sendCalled, 0, '不应触达连接池');
    } finally {
      server.close();
    }
  });

  it('放行时：POST /push 正常送达连接池', async () => {
    await setChannelConfig(true);
    const { startBridge } = await import('../src/aibot/bridge.mjs');
    let sendCalled = 0;
    const pool = { get: () => ({ alive: true, sendMessage: async () => { sendCalled += 1; return { errcode: 0 }; } }) };
    const server = await startBridge({ pool, port: 0 });
    try {
      const port = server.address().port;
      const res = await fetch(`http://127.0.0.1:${port}/push`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ botId: 'b1', target: 't1', content: 'hello' }),
      });
      const data = await res.json();
      assert.equal(data.ok, true);
      assert.equal(sendCalled, 1);
    } finally {
      server.close();
    }
  });
});

describe('③ daemon 聊天回复接同一道闸', () => {
  it('onFrame 回复路径调用 isWecomAibotPaused（源码断言）', () => {
    const src = readFileSync(join(__dirname, '../src/aibot/daemon.mjs'), 'utf8');
    assert.match(src, /isWecomAibotPaused/, 'daemon 必须引用通道闸');
    assert.match(src, /企微通道暂停中/, '暂停时应记日志跳过回复');
  });
});
