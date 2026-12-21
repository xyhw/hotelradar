// PostgreSQL 版模型集合（与 Mongo 模型 1:1 对应）
// 每个模型通过通用工厂生成，行为与 Mongoose 常用 API 对齐
import { createModel } from './modelFactory.mjs';
import { deriveDefaultsFromMongoose } from './deriveDefaults.mjs';
import mongoose from 'mongoose';

// 惰性默认值派生：不在此静态 import models/*（否则与“模型按 DB_DRIVER 反向 import postgres/models.mjs”
// 形成 ESM 循环依赖，导致进程崩溃）。改为 createModel 首次 create 时动态 import 同名 Mongoose 模型并缓存。
// 关键：DB_DRIVER=postgres 且设置 PG_URL 时，models/*.mjs 的默认导出会被切换成 PG 模型（无 .schema），
// 若仍取 mod.default 会派生出空 defaults，导致 queuedAt 等字段落 NULL。因此始终优先取 mongoose.models 里的
// 原始 Mongoose 模型（models/*.mjs 在导出切换前已用 mongoose.model(...) 注册），仅在缺失时才回退到动态 import。
const withDefaults = (table, mongoModelName, opts = {}) =>
  createModel(table, {
    ...opts,
    defaultsLoader: async () => {
      const registered = mongoose.models[mongoModelName];
      if (registered) return deriveDefaultsFromMongoose(registered);
      const mod = await import(`../../models/${mongoModelName}.mjs`);
      return deriveDefaultsFromMongoose(mongoose.models[mongoModelName] || mod.default);
    },
  });

// 注意：Mongo 的 User schema 未对 passwordHash 设 select:false，
// 登录流程依赖直接读取该字段，因此这里不能默认剔除（必须与 Mongo 行为一致）。
// 接口层不应把 user 文档整体回传，由各路由自行挑选字段。
export const PgUser = withDefaults('users', 'User', {
  methods: {
    // 与 Mongo userSchema.methods.isPlanActive 完全一致
    isPlanActive() {
      if (this.plan === 'free') return true;
      return Boolean(this.planExpiry && new Date(this.planExpiry) > new Date());
    },
  },
});
export const PgUserGroup = withDefaults('user_groups', 'UserGroup');
export const PgHotel = withDefaults('hotels', 'Hotel');
export const PgMonitorList = withDefaults('monitor_lists', 'MonitorList');
export const PgScrapeRecord = withDefaults('scrape_records', 'ScrapeRecord');
export const PgScrapeJob = withDefaults('scrape_jobs', 'ScrapeJob');
export const PgAlert = withDefaults('alerts', 'Alert');
export const PgAlertRule = withDefaults('alert_rules', 'AlertRule');
export const PgCreditAccount = withDefaults('credit_accounts', 'CreditAccount');
export const PgCreditLedger = withDefaults('credit_ledgers', 'CreditLedger');
export const PgCreditOrder = withDefaults('credit_orders', 'CreditOrder');
export const PgCreditRechargeRequest = withDefaults('credit_recharge_requests', 'CreditRechargeRequest');
export const PgOrder = withDefaults('orders', 'Order');
export const PgAibotBot = withDefaults('aibot_bots', 'AibotBot', {
  sensitive: ['bot_secret'],
  methods: { isUsable() { return this.status === 'active'; } },
});
export const PgAibotIdentity = withDefaults('aibot_identities', 'AibotIdentity', {
  sensitive: ['identity_code_hash'],
  methods: { isActive() { return this.status === 'active'; } },
});
export const PgAibotBinding = withDefaults('aibot_bindings', 'AibotBinding', {
  sensitive: ['webhook_key'],
  methods: { isPushable() { return this.status === 'active' && Boolean(this.chatid); } },
});
export const PgFeishuApp = withDefaults('feishu_apps', 'FeishuApp', {
  sensitive: ['app_secret'],
  methods: { isUsable() { return this.status === 'active'; } },
});
export const PgCtripSession = withDefaults('ctrip_sessions', 'CtripSession');
export const PgSystemConfig = withDefaults('system_configs', 'SystemConfig');
export const PgWechatConfig = withDefaults('wechat_configs', 'WechatConfig');
export const PgAiAdvicePageCache = withDefaults('ai_advice_page_caches', 'AiAdvicePageCache');
export const PgAiAdviceFeedback = withDefaults('ai_advice_feedbacks', 'AiAdviceFeedback');
export const PgRangeAdviceCache = withDefaults('range_advice_caches', 'RangeAdviceCache');
export const PgRangeAdviceLog = withDefaults('range_advice_logs', 'RangeAdviceLog');
export const PgGeoHotelCache = withDefaults('geo_hotel_caches', 'GeoHotelCache');
export const PgOperationLog = withDefaults('operation_logs', 'OperationLog');

// 表名 → 模型，供驱动切换时按需取用
export const pgModels = {
  User: PgUser,
  UserGroup: PgUserGroup,
  Hotel: PgHotel,
  MonitorList: PgMonitorList,
  ScrapeRecord: PgScrapeRecord,
  ScrapeJob: PgScrapeJob,
  Alert: PgAlert,
  AlertRule: PgAlertRule,
  CreditAccount: PgCreditAccount,
  CreditLedger: PgCreditLedger,
  CreditOrder: PgCreditOrder,
  CreditRechargeRequest: PgCreditRechargeRequest,
  Order: PgOrder,
  AibotBot: PgAibotBot,
  AibotIdentity: PgAibotIdentity,
  AibotBinding: PgAibotBinding,
  FeishuApp: PgFeishuApp,
  CtripSession: PgCtripSession,
  SystemConfig: PgSystemConfig,
  WechatConfig: PgWechatConfig,
  AiAdvicePageCache: PgAiAdvicePageCache,
  AiAdviceFeedback: PgAiAdviceFeedback,
  RangeAdviceCache: PgRangeAdviceCache,
  RangeAdviceLog: PgRangeAdviceLog,
  GeoHotelCache: PgGeoHotelCache,
  OperationLog: PgOperationLog,
};
