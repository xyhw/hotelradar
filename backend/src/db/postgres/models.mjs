// PostgreSQL 版模型集合（与 Mongo 模型 1:1 对应）
// 每个模型通过通用工厂生成，行为与 Mongoose 常用 API 对齐
import { createModel } from './modelFactory.mjs';

// 注意：Mongo 的 User schema 未对 passwordHash 设 select:false，
// 登录流程依赖直接读取该字段，因此这里不能默认剔除（必须与 Mongo 行为一致）。
// 接口层不应把 user 文档整体回传，由各路由自行挑选字段。
export const PgUser = createModel('users', {
  methods: {
    // 与 Mongo userSchema.methods.isPlanActive 完全一致
    isPlanActive() {
      if (this.plan === 'free') return true;
      return Boolean(this.planExpiry && new Date(this.planExpiry) > new Date());
    },
  },
});
export const PgUserGroup = createModel('user_groups');
export const PgHotel = createModel('hotels');
export const PgMonitorList = createModel('monitor_lists');
export const PgScrapeRecord = createModel('scrape_records');
export const PgScrapeJob = createModel('scrape_jobs');
export const PgAlert = createModel('alerts');
export const PgAlertRule = createModel('alert_rules');
export const PgCreditAccount = createModel('credit_accounts');
export const PgCreditLedger = createModel('credit_ledgers');
export const PgCreditOrder = createModel('credit_orders');
export const PgCreditRechargeRequest = createModel('credit_recharge_requests');
export const PgOrder = createModel('orders');
export const PgAibotBot = createModel('aibot_bots', {
  sensitive: ['bot_secret'],
  methods: { isUsable() { return this.status === 'active'; } },
});
export const PgAibotIdentity = createModel('aibot_identities', {
  sensitive: ['identity_code_hash'],
  methods: { isActive() { return this.status === 'active'; } },
});
export const PgAibotBinding = createModel('aibot_bindings', {
  sensitive: ['webhook_key'],
  methods: { isPushable() { return this.status === 'active' && Boolean(this.chatid); } },
});
export const PgFeishuApp = createModel('feishu_apps', {
  sensitive: ['app_secret'],
  methods: { isUsable() { return this.status === 'active'; } },
});
export const PgCtripSession = createModel('ctrip_sessions');
export const PgSystemConfig = createModel('system_configs');
export const PgWechatConfig = createModel('wechat_configs');
export const PgAiAdvicePageCache = createModel('ai_advice_page_caches');
export const PgAiAdviceFeedback = createModel('ai_advice_feedbacks');
export const PgRangeAdviceCache = createModel('range_advice_caches');
export const PgRangeAdviceLog = createModel('range_advice_logs');
export const PgGeoHotelCache = createModel('geo_hotel_caches');
export const PgOperationLog = createModel('operation_logs');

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
