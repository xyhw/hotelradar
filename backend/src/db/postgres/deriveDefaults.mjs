// backend/src/db/postgres/deriveDefaults.mjs
//
// 单一事实源：从 Mongoose 模型 schema 派生字段默认值，供给 PG 适配层 create() 套用。
// 目的：让 PG 与 Mongo 在“未显式设置字段时的默认值”上行为一致，
// 避免 queuedAt 等字段落 NULL（撞 NOT NULL / 把 epoch 毫秒写进 INTEGER）。
//
// 注意：这里只读取默认值定义，不连接数据库（Mongoose 模型可离线 import）。
// 默认值为函数（Date.now / 数组字面量 defaultFn 等）时，保留为“原函数”，
// 由 create() 在每次插入时调用求值（时间字段取当前时间）。

/**
 * 从 Mongoose 模型派生 defaults 对象。
 * @param {import('mongoose').Model} model
 * @returns {Record<string, unknown>}
 */
export function deriveDefaultsFromMongoose(model) {
  const out = {};
  const paths = (model && model.schema && model.schema.paths) || {};
  for (const [key, schemaType] of Object.entries(paths)) {
    // 跳过系统字段与“嵌套子路径”（含点号，如 hotelMeta.roomCount）——
    // 嵌套默认值由父对象的默认值整体承载，不能拆成独立列名。
    if (key === '_id' || key === '__v' || key === 'createdAt' || key === 'updatedAt') continue;
    if (key.includes('.')) continue;
    if (!schemaType) continue;
    // 用 hasOwnProperty 判断是否“显式声明了 default”，区分“无默认值”和“默认值恰为 undefined”
    if (!Object.prototype.hasOwnProperty.call(schemaType, 'defaultValue')) continue;
    const dv = schemaType.defaultValue;
    if (dv === undefined) continue;
    const instance = schemaType.instance;
    // 统一产出“求值函数”，由 create() 调用；按字段类型做必要转换：
    if (instance === 'Date') {
      // Date 默认值（Date.now 等）求值可能得到毫秒数，需包成 Date 才能写 TIMESTAMPTZ
      out[key] = () => {
        const v = typeof dv === 'function' ? dv() : dv;
        if (v === null || v === undefined) return null;
        return v instanceof Date ? v : new Date(v);
      };
    } else if (instance === 'Array') {
      out[key] = () => { const v = typeof dv === 'function' ? dv() : dv; return Array.isArray(v) ? [...v] : []; };
    } else if (typeof dv === 'function') {
      out[key] = () => dv();
    } else if (dv && typeof dv === 'object') {
      out[key] = () => structuredClone(dv);
    } else {
      out[key] = () => dv;
    }
  }
  return out;
}
