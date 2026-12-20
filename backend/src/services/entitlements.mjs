import SystemConfig from '../models/SystemConfig.mjs';

// 三档制：free 体验漏斗 / pro 主力营收档 / enterprise 连锁版（能力上限）
// api 档已删除（生产 0 用户）。设计文档：docs/superpowers/specs/2026-10-08-plan-redesign-design.md
export const PLAN_CODES = ['free', 'pro', 'enterprise'];

// 采集停采窗口默认口径（三档相同）：夜间 02-06 + 上午 08-12（start===end 视为该窗口禁用）。
// 放进套餐定义，使“窗口”与“间隔/配额”同源；将来若要分档差异化，仅需改这里对应档的值。
const DEFAULT_SCRAPE_WINDOW = {
  scrapeWindowStart: 2,
  scrapeWindowEnd: 6,
  scrapeWindow2Start: 8,
  scrapeWindow2End: 12,
};

export const DEFAULT_PLAN_DEFINITIONS = [
  {
    code: 'free',
    name: '免费版',
    description: '体验漏斗：1 店 + 3 家本集团竞争圈 + 企微私聊告警',
    enabled: true,
    creditCostMonthly: 0,
    hotelLimit: 1,
    monitorIntervalMin: 60,
    instantScrapeDailyLimit: 5,
    ...DEFAULT_SCRAPE_WINDOW,
    aiAdviceMonthlyLimit: 5,
    competitorLimit: 3,
    competitorCrossBrandEnabled: false,
    competitorChangeCooldownDays: 7,
    stockFieldVisible: false,
    premiumCompareEnabled: false,
    alertActiveRuleLimit: 3,
    alertCustomRuleEnabled: false,
    aiDailyReportEnabled: false,
    wecomBotLimit: 0,
    wecomGroupNotifyEnabled: false,
    multiChannelEnabled: false,
    reportsAdvancedEnabled: false,
  },
  {
    code: 'pro',
    name: '专业版',
    description: '主力档：5 家跨集团竞争圈 + 库存溢价深度 + 群通知',
    enabled: true,
    creditCostMonthly: 99,
    hotelLimit: 3,
    monitorIntervalMin: 30,
    instantScrapeDailyLimit: 50,
    ...DEFAULT_SCRAPE_WINDOW,
    aiAdviceMonthlyLimit: 150,
    competitorLimit: 5,
    competitorCrossBrandEnabled: true,
    competitorChangeCooldownDays: 0,
    stockFieldVisible: true,
    premiumCompareEnabled: true,
    alertActiveRuleLimit: 5,
    alertCustomRuleEnabled: true,
    aiDailyReportEnabled: true,
    wecomBotLimit: 1,
    wecomGroupNotifyEnabled: true,
    multiChannelEnabled: true,
    reportsAdvancedEnabled: true,
  },
  {
    code: 'enterprise',
    name: '连锁版',
    description: '能力上限：多店多群，连锁协同',
    enabled: true,
    creditCostMonthly: 999,
    hotelLimit: 20,
    monitorIntervalMin: 20,
    instantScrapeDailyLimit: 200,
    ...DEFAULT_SCRAPE_WINDOW,
    aiAdviceMonthlyLimit: 900,
    competitorLimit: 10,
    competitorCrossBrandEnabled: true,
    competitorChangeCooldownDays: 0,
    stockFieldVisible: true,
    premiumCompareEnabled: true,
    alertActiveRuleLimit: 20,
    alertCustomRuleEnabled: true,
    aiDailyReportEnabled: true,
    wecomBotLimit: 3,
    wecomGroupNotifyEnabled: true,
    multiChannelEnabled: true,
    reportsAdvancedEnabled: true,
  },
];

export async function getMonitorIntervalMinLimit() {
  const row = await SystemConfig.findOne({ key: 'monitor_interval_min_limit' }).lean();
  const n = Number(row?.value);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 15;
}

// 合并套餐定义（默认值 + 后台保存覆盖）；导出供测试使用
export function mergePlanDefinition(base, saved = {}, minLimit = 15) {
  const monitorIntervalMinRaw = Number(saved?.monitorIntervalMin);
  const monitorIntervalMin = Number.isFinite(monitorIntervalMinRaw)
    ? Math.max(minLimit, Math.floor(monitorIntervalMinRaw))
    : base.monitorIntervalMin;

  return {
    code: base.code,
    name: String(saved?.name || base.name),
    description: String(saved?.description || base.description || ''),
    enabled: saved?.enabled !== false,
    creditCostMonthly: Number.isFinite(Number(saved?.creditCostMonthly)) ? Math.max(0, Math.floor(Number(saved.creditCostMonthly))) : base.creditCostMonthly,
    hotelLimit: Number.isFinite(Number(saved?.hotelLimit)) ? Math.max(1, Math.floor(Number(saved.hotelLimit))) : base.hotelLimit,
    monitorIntervalMin,
    instantScrapeDailyLimit: Number.isFinite(Number(saved?.instantScrapeDailyLimit)) ? Math.max(0, Math.floor(Number(saved.instantScrapeDailyLimit))) : base.instantScrapeDailyLimit,
    // 采集停采窗口（三档默认相同，可被后台按档覆盖；start===end 视为禁用该窗口）
    scrapeWindowStart: Number.isFinite(Number(saved?.scrapeWindowStart)) ? Math.max(0, Math.floor(Number(saved.scrapeWindowStart))) : base.scrapeWindowStart,
    scrapeWindowEnd: Number.isFinite(Number(saved?.scrapeWindowEnd)) ? Math.max(0, Math.floor(Number(saved.scrapeWindowEnd))) : base.scrapeWindowEnd,
    scrapeWindow2Start: Number.isFinite(Number(saved?.scrapeWindow2Start)) ? Math.max(0, Math.floor(Number(saved.scrapeWindow2Start))) : base.scrapeWindow2Start,
    scrapeWindow2End: Number.isFinite(Number(saved?.scrapeWindow2End)) ? Math.max(0, Math.floor(Number(saved.scrapeWindow2End))) : base.scrapeWindow2End,
    aiAdviceMonthlyLimit: Number.isFinite(Number(saved?.aiAdviceMonthlyLimit)) ? Math.max(0, Math.floor(Number(saved.aiAdviceMonthlyLimit))) : base.aiAdviceMonthlyLimit,
    competitorLimit: Number.isFinite(Number(saved?.competitorLimit)) && Number(saved.competitorLimit) >= 1 ? Math.floor(Number(saved.competitorLimit)) : base.competitorLimit,
    competitorCrossBrandEnabled: saved?.competitorCrossBrandEnabled === undefined ? base.competitorCrossBrandEnabled : saved.competitorCrossBrandEnabled === true,
    competitorChangeCooldownDays: Number.isFinite(Number(saved?.competitorChangeCooldownDays)) ? Math.max(0, Math.floor(Number(saved.competitorChangeCooldownDays))) : base.competitorChangeCooldownDays,
    stockFieldVisible: saved?.stockFieldVisible === undefined ? base.stockFieldVisible : saved.stockFieldVisible === true,
    premiumCompareEnabled: saved?.premiumCompareEnabled === undefined ? base.premiumCompareEnabled : saved.premiumCompareEnabled === true,
    alertActiveRuleLimit: Number.isFinite(Number(saved?.alertActiveRuleLimit)) ? Math.max(0, Math.floor(Number(saved.alertActiveRuleLimit))) : base.alertActiveRuleLimit,
    alertCustomRuleEnabled: saved?.alertCustomRuleEnabled === undefined ? base.alertCustomRuleEnabled : saved.alertCustomRuleEnabled === true,
    aiDailyReportEnabled: saved?.aiDailyReportEnabled === undefined ? base.aiDailyReportEnabled : saved.aiDailyReportEnabled === true,
    wecomBotLimit: Number.isFinite(Number(saved?.wecomBotLimit)) ? Math.max(0, Math.floor(Number(saved.wecomBotLimit))) : base.wecomBotLimit,
    wecomGroupNotifyEnabled: saved?.wecomGroupNotifyEnabled === undefined ? base.wecomGroupNotifyEnabled : saved.wecomGroupNotifyEnabled === true,
    multiChannelEnabled: saved?.multiChannelEnabled === undefined ? base.multiChannelEnabled : saved.multiChannelEnabled === true,
    reportsAdvancedEnabled: saved?.reportsAdvancedEnabled === undefined ? base.reportsAdvancedEnabled : saved.reportsAdvancedEnabled === true,
  };
}

export async function getPlanDefinitions() {
  const [row, minLimit] = await Promise.all([
    SystemConfig.findOne({ key: 'admin.planDefinitions' }).lean(),
    getMonitorIntervalMinLimit(),
  ]);
  const saved = Array.isArray(row?.value) ? row.value : [];
  const byCode = new Map(saved.map((x) => [String(x?.code), x]));
  return DEFAULT_PLAN_DEFINITIONS.map((base) => mergePlanDefinition(base, byCode.get(base.code), minLimit));
}

export async function savePlanDefinitions(list) {
  await SystemConfig.findOneAndUpdate(
    { key: 'admin.planDefinitions' },
    { value: list },
    { upsert: true, new: true }
  );
}

export async function getPlanDefinitionsMap() {
  const plans = await getPlanDefinitions();
  return new Map(plans.map((plan) => [String(plan.code), plan]));
}

export async function getPlanDefinition(code = 'free') {
  const map = await getPlanDefinitionsMap();
  const key = String(code);
  const plan = map.get(key);
  if (plan) return plan;
  // 未知档位（已删除的 api 档 / 脏数据）：回退 free 并告警，绝不返回 undefined
  if (key !== 'free') {
    console.warn(`[entitlements] unknown plan code "${key}", falling back to free`);
  }
  return map.get('free') || DEFAULT_PLAN_DEFINITIONS[0];
}

// B2 有效档位解析：付费档过期按 free 结算（与 isPlanActive 前置惯例一致）；
// 无 isPlanActive 方法时（lean/普通对象）内联自查 planExpiry。
export function resolveActivePlan(user) {
  const plan = String(user?.plan || 'free');
  if (plan === 'free') return 'free';
  const active = typeof user?.isPlanActive === 'function'
    ? user.isPlanActive()
    : (() => {
        const exp = user?.planExpiry ? new Date(user.planExpiry).getTime() : null;
        // 与 User.isPlanActive 同语义：无到期日 = 过期（付费档必须显式到期日）。
        // 旧实现 !exp → true 会让无到期日的付费档拿到完整权益，与 model 判定/前端展示打架。
        return exp && Number.isFinite(exp) ? exp > Date.now() : false;
      })();
  return active ? plan : 'free';
}

export async function getUserEntitlements(user) {
  return getPlanDefinition(resolveActivePlan(user));
}
