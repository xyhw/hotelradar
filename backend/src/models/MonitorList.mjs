// src/models/MonitorList.mjs
import mongoose from 'mongoose';

const candidateHotelSchema = new mongoose.Schema({
  hotelId: { type: String, default: '' },
  providerId: { type: String, default: 'jinjiang' },
  providerHotelId: { type: String, default: '' },
  name: { type: String, default: '' },
  brand: { type: String, default: '' },
  city: { type: String, default: '' },
  cityCode: { type: String, default: '' },
  address: { type: String, default: '' },
  detailUrl: { type: String, default: '' },
  lat: { type: Number, default: null },
  lng: { type: Number, default: null },
  distance: { type: Number, default: null },
}, { _id: false });

const competitorHotelSchema = new mongoose.Schema({
  hotelId: { type: String, default: '' },
  providerId: { type: String, default: 'jinjiang' },
  providerHotelId: { type: String, default: '' },
  name: { type: String, default: '' },
  brand: { type: String, default: '' },
  city: { type: String, default: '' },
  cityCode: { type: String, default: '' },
  address: { type: String, default: '' },
  detailUrl: { type: String, default: '' },
  lat: { type: Number, default: null },
  lng: { type: Number, default: null },
  distance: { type: Number, default: null },
  source: { type: String, default: '' },
  addedAt: { type: Date, default: null },
}, { _id: false });

const monitorListSchema = new mongoose.Schema({
  userId:   { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  hotelId:  { type: String, required: true },
  // own=用户自己的酒店；competitor=为竞对采集而存在的隐藏目标（不出现在“我的酒店”）
  role:     { type: String, enum: ['own', 'competitor'], default: 'own', index: true },
  providerId: { type: String, default: 'jinjiang' },
  providerHotelId: { type: String, default: '' },
  name:     { type: String, default: '' },
  brand:    { type: String, default: '' },
  brandCode:{ type: String, default: '' },
  city:     { type: String, default: '' },
  cityCode: { type: String, default: '' },
  lat:      { type: Number, default: null },
  lng:      { type: Number, default: null },
  address:  { type: String, default: '' },
  detailUrl:{ type: String, default: '' },
  rateUrl:  { type: String, default: '' },
  metaUpdatedAt: { type: Date, default: null },
  // 酒店基础信息：采集到一次后复用
  roomCount: { type: Number, default: null },
  renovationTime: { type: String, default: '' },
  // 附近酒店候选（系统按地理位置给出，供用户选择）
  nearbyCandidates: { type: [candidateHotelSchema], default: [] },
  // 用户确认后的竞争圈酒店（最多 3 家）
  competitorHotels: { type: [competitorHotelSchema], default: [] },
  competitorUpdatedAt: { type: Date, default: null },
  competitorNextAdjustAt: { type: Date, default: null },
  // 兼容旧字段
  nearbyHotelIds: { type: [String], default: [] },
  // P1-d 失败退避：连续失败计数 + 下次可调度时间（仅约束 scheduler 源；manual/monitor_add 不受限）
  scrapeConsecutiveFailures: { type: Number, default: 0 },
  scrapeNextEligibleAt: { type: Date, default: null },
  isActive: { type: Boolean, default: true },
  addedAt:  { type: Date, default: Date.now },
}, { timestamps: true });

monitorListSchema.index({ userId: 1, hotelId: 1 }, { unique: true });

// 始终注册 Mongoose 模型（保持 mongoose.models.MonitorList 可用，MongoDB 路径不变）
const mongoModel = mongoose.model('MonitorList', monitorListSchema);

// 驱动切换：DB_DRIVER=postgres 且配置了 PG_URL 时，默认导出改为 PostgreSQL 实现。
// 业务代码仍 `import MonitorList from '.../MonitorList.mjs'`，无需改动。
const usePg =
  String(process.env.DB_DRIVER || 'mongo').toLowerCase() === 'postgres' && !!process.env.PG_URL;

export default usePg
  ? (await import('../db/postgres/models.mjs')).PgMonitorList
  : mongoModel;
