// src/models/ScrapeRecord.mjs
import mongoose from 'mongoose';

const roomSchema = new mongoose.Schema({
  name:     String,
  area:     String,
  minPrice: Number,
  stock:    Number,
  // '未知' 表示数据源没给库存值（stock=null），与「售罄」严格区分：
  // 早期把缺失库存默认成 0 再判售罄，会凭空造出市场紧张假信号。
  status:   { type: String, enum: ['充足', '偏少', '紧张', '售罄', '未知'], default: '充足' },
}, { _id: false });

const futureDaySchema = new mongoose.Schema({
  date: { type: String, required: true },
  minPrice: { type: Number, default: 0 },
  avgPrice: { type: Number, default: 0 },
  maxPrice: { type: Number, default: 0 },
  totalAvailableRooms: { type: Number, default: null },
  soldOutRate: { type: Number, default: null },
  rooms: [{
    name: String,
    minPrice: Number,
    stock: Number,
    status: { type: String, enum: ['充足', '偏少', '紧张', '售罄', '未知'], default: '充足' },
  }],
}, { _id: false });

const scrapeRecordSchema = new mongoose.Schema({
  userId:      { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  hotelId:     { type: String, required: true, index: true },
  providerId:  { type: String, required: true, index: true },
  providerHotelId: { type: String, required: true },
  hotelName:   { type: String, default: '' },
  // 酒店基础信息：采集到后可长期复用，不要求每次都重新抓取
  hotelMeta: {
    roomCount: { type: Number, default: null },
    renovationTime: { type: String, default: '' },
  },
  date:        { type: String, required: true },  // YYYY-MM-DD
  checkIn:     { type: String },
  checkOut:    { type: String },
  minPrice:    { type: Number, default: 0 },
  avgPrice:    { type: Number, default: 0 },
  maxPrice:    { type: Number, default: 0 },
  soldOutRate: { type: Number, default: 0 },
  rooms:       [roomSchema],
  // 未来7天远期价格（每天首次自动采集或手动采集更新）
  futurePrices: [futureDaySchema],
  nearby:      [{
    hotelId: String,
    providerId: String,
    providerHotelId: String,
    cityCode: String,
    name: String,
    minPrice: Number,
    distance: Number,
  }],
  // 时间点 AI 建议：抓一次生成一次，持久化保存，用于事后复盘
  pointAdvice: {
    summary: { type: String, default: '' },
    trend: { type: String, default: '' },
    inventory: { type: String, default: '' },
    action: { type: String, default: '' },
    sampleCount: { type: Number, default: null },
    basis: { type: mongoose.Schema.Types.Mixed, default: null },
    actionData: { type: mongoose.Schema.Types.Mixed, default: null },
    // 预测层（2026-10-30）：价格预测/竞对反应预测/数据缺口，供 AI 与卡片消费
    forecast: { type: mongoose.Schema.Types.Mixed, default: null },
    llmMeta: { type: mongoose.Schema.Types.Mixed, default: null },
    generatedAt: { type: Date, default: null },
    // 六步决策法所需的输入信号（2026-10-31 修复信号失血）：
    // 此前未声明，Mongoose 严格模式会把 buildAiAdvice 算好的这些信号静默剥离，
    // 导致读库重算时 LLM 只能拿到 priceSignals=null / roomTier=null，六步决策沦为空转。
    priceSignals: { type: mongoose.Schema.Types.Mixed, default: null },
    historicalPatterns: { type: mongoose.Schema.Types.Mixed, default: null },
    adviceReview: { type: mongoose.Schema.Types.Mixed, default: null },
    competitorProfiles: { type: mongoose.Schema.Types.Mixed, default: null },
    roomTier: { type: mongoose.Schema.Types.Mixed, default: null },
    holidaySignal: { type: mongoose.Schema.Types.Mixed, default: null },
    futureSignals: { type: mongoose.Schema.Types.Mixed, default: null },
  },
  // 记录来源标记（2026-11-07 空建议修复 W1）：competitor-snapshot = 竞对快照落库
  //（此类记录无 pointAdvice，读层遇空建议时回退上一时点有内容的建议）
  snapshotSource: { type: String, default: null },
  localClient: {
    idempotencyKey: { type: String, default: '' },
    clientInstanceId: { type: String, default: '' },
    clientVersion: { type: String, default: '' },
    parserVersion: { type: String, default: '' },
  },
  raw:         { type: mongoose.Schema.Types.Mixed },  // 原始数据备份
  // 供应商真实抓取时间：复用快照时保留源快照时间，页面展示「实际采集时间」
  scrapedAt:   { type: Date, default: Date.now },
  // 数据交付给该用户的时间（2026-11-07）：调度器按它推进用户采集间隔。
  // 与 scrapedAt 分开，才能既展示真实采集时间，又让复用服务被正确计入用户间隔。
  servedAt:    { type: Date, default: Date.now },
}, { timestamps: true });

scrapeRecordSchema.index({ userId: 1, providerId: 1, providerHotelId: 1, date: 1 });
scrapeRecordSchema.index({ userId: 1, hotelId: 1, date: 1 });
scrapeRecordSchema.index({ date: -1, scrapedAt: -1 });
scrapeRecordSchema.index({ scrapedAt: 1 }, { expireAfterSeconds: 365 * 24 * 3600 }); // TTL
// 统一采集快照门索引（2026-11-07）：按 hotelId + scrapedAt 降序找任意用户的最近快照，
// 去重键不含 userId（数据与用户无关）——无此前缀索引会全表扫。
scrapeRecordSchema.index({ hotelId: 1, scrapedAt: -1 });
// 调度器按「用户 + 门店」取最近服务时间推进间隔（2026-11-07）
scrapeRecordSchema.index({ userId: 1, hotelId: 1, servedAt: -1 });
scrapeRecordSchema.index({ userId: 1, 'localClient.idempotencyKey': 1 }, {
  unique: true,
  partialFilterExpression: { 'localClient.idempotencyKey': { $type: 'string', $gt: '' } },
});

// 始终注册 Mongoose 模型（MongoDB 路径保持完全不变）
const mongoModel = mongoose.model('ScrapeRecord', scrapeRecordSchema);

// 驱动切换：DB_DRIVER=postgres 且配置 PG_URL 时，默认导出改为 PostgreSQL 实现
const usePg =
  String(process.env.DB_DRIVER || 'mongo').toLowerCase() === 'postgres' && !!process.env.PG_URL;

export default usePg
  ? (await import('../db/postgres/models.mjs')).PgScrapeRecord
  : mongoModel;