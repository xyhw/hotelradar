// src/models/GeoHotelCache.mjs
// 「查询即积累」地理坐标缓存：每次附近查询召回的华住/锦江行自带官方高德坐标，
// 顺手 upsert 到此集合；后续查询把本地命中行与 API 行合并，
// 库越用越全，华住商圈吸附/单点截断的影响持续衰减。
// 终局演进：未来有华住 B2B 企业凭证时，用同一定义灌入全量门店即可（表结构已就绪）。
import mongoose from 'mongoose';

const geoHotelCacheSchema = new mongoose.Schema({
  // 联合唯一键：同一集团门店 ID 只存一行
  providerId: { type: String, required: true, index: true },
  providerHotelId: { type: String, required: true },
  hotelId: { type: String, default: '' }, // huazhu:xxx 形态（可选，查询层可自行拼）
  name: { type: String, default: '' },
  brand: { type: String, default: '' },
  city: { type: String, default: '' },
  address: { type: String, default: '' },
  lat: { type: Number, required: true },
  lng: { type: Number, required: true },
  // GeoJSON 冗余存储（$nearSphere 检索用；GeoJSON 顺序 lng 在前），与 lat/lng 同步写入
  location: {
    type: { type: String, enum: ['Point'], default: 'Point' },
    coordinates: { type: [Number], default: undefined },
  },
  price: { type: Number, default: null }, // 采集时的起价快照（可选）
  source: { type: String, default: 'nearby-query' }, // 数据来源：nearby-query / b2b-import / manual
}, { timestamps: true });

geoHotelCacheSchema.index({ providerId: 1, providerHotelId: 1 }, { unique: true });
// 空间检索：2dsphere 支持 $nearSphere；备用 lat/lng 平面索引
geoHotelCacheSchema.index({ location: '2dsphere' });
geoHotelCacheSchema.index({ lat: 1, lng: 1 });

// 始终注册 Mongoose 模型（MongoDB 路径保持完全不变）
const mongoModel = mongoose.model('GeoHotelCache', geoHotelCacheSchema);

// 驱动切换：DB_DRIVER=postgres 且配置 PG_URL 时，默认导出改为 PostgreSQL 实现
const usePg =
  String(process.env.DB_DRIVER || 'mongo').toLowerCase() === 'postgres' && !!process.env.PG_URL;

export default usePg
  ? (await import('../db/postgres/models.mjs')).PgGeoHotelCache
  : mongoModel;
// 确保空间索引就位（字段后加的场景下旧表残留索引，$nearSphere 缺索引会直接报错；
// 显式同步一次，失败静默——查询层已有 catch 退化）
if (!usePg) mongoose.model('GeoHotelCache').syncIndexes().catch(() => {});
