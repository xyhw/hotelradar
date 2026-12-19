// src/models/WechatConfig.mjs - 微信公众号配置
import mongoose from 'mongoose';

const wechatConfigSchema = new mongoose.Schema({
  // 配置键名
  key: { type: String, required: true, unique: true, index: true },
  // 配置值
  value: { type: String, required: true, default: '' },
  // 配置描述（用于UI展示）
  description: { type: String, default: '' },
  // 是否敏感（如secret，后台展示时会脱敏）
  isSensitive: { type: Boolean, default: false },
  // 配置分组
  group: { type: String, enum: ['basic', 'template', 'oauth', 'server'], default: 'basic' },
  // 排序权重
  sortOrder: { type: Number, default: 0 },
}, { timestamps: true });

// 静态方法：获取配置值
wechatConfigSchema.statics.getValue = async function(key, defaultValue = '') {
  const doc = await this.findOne({ key });
  return doc ? doc.value : defaultValue;
};

// 静态方法：设置配置值
wechatConfigSchema.statics.setValue = async function(key, value) {
  return this.findOneAndUpdate(
    { key },
    { value, updatedAt: new Date() },
    { upsert: true, new: true }
  );
};

// 静态方法：批量获取配置
wechatConfigSchema.statics.getBulk = async function(keys) {
  const docs = await this.find({ key: { $in: keys } }).lean();
  const result = {};
  keys.forEach(key => {
    const doc = docs.find(d => d.key === key);
    result[key] = doc ? doc.value : '';
  });
  return result;
};

// 静态方法：初始化默认配置
wechatConfigSchema.statics.initDefaults = async function() {
  const defaults = [
    { key: 'WX_MP_APPID', value: '', description: '公众号 AppID', isSensitive: false, group: 'basic', sortOrder: 1 },
    { key: 'WX_MP_SECRET', value: '', description: '公众号 Secret', isSensitive: true, group: 'basic', sortOrder: 2 },
    { key: 'WX_MP_TOKEN', value: '', description: '服务器验证 Token', isSensitive: false, group: 'server', sortOrder: 1 },
    { key: 'WX_MP_ENCODING_AES_KEY', value: '', description: '消息加解密密钥（可选）', isSensitive: true, group: 'server', sortOrder: 2 },
    { key: 'WX_MP_TEMPLATE_PRICE', value: '', description: '价格预警模板ID', isSensitive: false, group: 'template', sortOrder: 1 },
    { key: 'WX_MP_TEMPLATE_STOCK', value: '', description: '库存预警模板ID', isSensitive: false, group: 'template', sortOrder: 2 },
    { key: 'WX_MP_TEMPLATE_REPORT', value: '', description: '日报通知模板ID', isSensitive: false, group: 'template', sortOrder: 3 },
    { key: 'WX_MP_TEMPLATE_WELCOME', value: '', description: '欢迎消息模板ID（可选）', isSensitive: false, group: 'template', sortOrder: 4 },
    { key: 'WX_OAUTH_SCOPE', value: 'snsapi_base', description: '授权类型: snsapi_base(静默) 或 snsapi_userinfo(弹窗)', isSensitive: false, group: 'oauth', sortOrder: 1 },
    { key: 'WX_MP_WELCOME_TEXT', value: '欢迎关注 HotelRadar！我们将为您提供实时的酒店价格监控与预警服务。', description: '关注时自动回复的文本', isSensitive: false, group: 'basic', sortOrder: 10 },
  ];

  for (const item of defaults) {
    const exists = await this.exists({ key: item.key });
    if (!exists) {
      await this.create(item);
    }
  }
};

// 始终注册 Mongoose 模型（MongoDB 路径保持完全不变）
const mongoModel = mongoose.model('WechatConfig', wechatConfigSchema);

// 驱动切换：DB_DRIVER=postgres 且配置 PG_URL 时，默认导出改为 PostgreSQL 实现
const usePg =
  String(process.env.DB_DRIVER || 'mongo').toLowerCase() === 'postgres' && !!process.env.PG_URL;

export default usePg
  ? (await import('../db/postgres/models.mjs')).PgWechatConfig
  : mongoModel;