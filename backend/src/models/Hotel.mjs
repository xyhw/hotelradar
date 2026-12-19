// src/models/Hotel.mjs
import mongoose from 'mongoose';

const hotelSchema = new mongoose.Schema({
  hotelId:   { type: String, required: true, unique: true, index: true },
  name:      { type: String, required: true },
  brand:     { type: String, default: '' },
  city:      { type: String, default: '' },
  address:   { type: String, default: '' },
  lat:       { type: Number, default: null },
  lng:       { type: Number, default: null },
  rating:    { type: Number, default: 0 },
  tags:      [String],
  updatedAt: { type: Date, default: Date.now },
}, { timestamps: true });

hotelSchema.index({ city: 1 });
hotelSchema.index({ lat: 1, lng: 1 });

// 始终注册 Mongoose 模型（MongoDB 路径保持完全不变）
const mongoModel = mongoose.model('Hotel', hotelSchema);

// 驱动切换：DB_DRIVER=postgres 且配置 PG_URL 时，默认导出改为 PostgreSQL 实现
const usePg =
  String(process.env.DB_DRIVER || 'mongo').toLowerCase() === 'postgres' && !!process.env.PG_URL;

export default usePg
  ? (await import('../db/postgres/models.mjs')).PgHotel
  : mongoModel;