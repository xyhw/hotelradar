// src/aibot/channelGate.mjs
// 企微通道出站总闸（2026-11-08 用户发现通道已暂停仍在发内容）
//
// 根因：后台 admin.channels 已关闭 wecom_webhook/wecom_aibot，但 daemon 进程
//   ① 对用户聊天回复（replyWelcome/replyStream）不检查开关；
//   ② 告警私聊卡片经桥 /push 也不检查（告警侧只门控了 wecom_webhook）。
// 本闸在 daemon 出站总口统一收口：桥 /push 与聊天回复先查
//   admin.channels.wecom_aibot.enabled。
//
// 语义与 notifyChannels 注册表对齐：wecom_aibot 默认启用，
// 仅当配置里显式 false 才算暂停；SystemConfig 查询故障时放行（不扩大故障）。
// 60 秒记忆：群消息高频时避免每条消息查库；后台改开关最迟 60s 生效。
import mongoose from 'mongoose';

const GATE_MEMO_MS = 60_000;
let memo = { at: 0, paused: false };

export async function isWecomAibotPaused() {
  const now = Date.now();
  if (now - memo.at < GATE_MEMO_MS) return memo.paused;
  // 未连库（如桥的单元测试/DB 瞬断）直接放行：findOne 会被 mongoose 缓冲挂起 10s，
  // 既拖死出站也会让桥超时——闸故障宁可放行，不扩大成全通道失联。
  // 连接可用性判断需按驱动区分：PG 模式下 mongoose.connection 永远是 0，
  // 若沿用原判断会直接跳过闸门检查。
  const usePg = String(process.env.DB_DRIVER || 'mongo').toLowerCase() === 'postgres' && !!process.env.PG_URL;
  if (!usePg && mongoose.connection.readyState !== 1) {
    memo = { at: now, paused: false };
    return false;
  }
  let paused = false;
  try {
    // 不能用 mongoose.models.X 短路：会绕过 DB_DRIVER 切换
    const SystemConfig = (await import('../models/SystemConfig.mjs')).default;
    const row = await SystemConfig.findOne({ key: 'admin.channels' }).lean();
    paused = row?.value?.wecom_aibot?.enabled === false;
  } catch {
    paused = false; // 查询故障放行：闸故障不应扩大成全通道失联
  }
  memo = { at: now, paused };
  return paused;
}

export function resetWecomAibotGateMemo() {
  memo = { at: 0, paused: false };
}

export default { isWecomAibotPaused, resetWecomAibotGateMemo };
