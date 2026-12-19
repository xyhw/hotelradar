// 通用 PG 模型工厂：一次实现，26 张表复用
// 目标：提供与 Mongoose 同形的 API，让原有业务代码尽量少改
import { query, newObjectId } from './connection.mjs';
import { buildWhere, buildOrderBy, excludedFields } from './queryBuilder.mjs';

const snake = (f) => f.replace(/[A-Z]/g, (c) => '_' + c.toLowerCase());
const camel = (f) => f.replace(/_([a-z])/g, (_, c) => c.toUpperCase());

// 需要按 JSONB 写入的列：对象/数组直接交给 pg 会报 invalid input syntax for type json，
// 必须先 JSON.stringify。这里按名字识别常见的嵌套字段。
const JSONB_COLUMNS = new Set([
  'auth_providers', 'notification_config', 'entitlements', 'user_ids',
  'tags', 'candidates', 'competitors', 'pull_coordinates', 'hotel_meta',
  'rooms', 'future_prices', 'nearby', 'point_advice', 'local_client',
  'competitor_hotel_ids', 'competitor_results', 'basis', 'meta', 'detail',
  'value', 'payload', 'advice', 'reason_signals', 'pattern_keys', 'location',
]);

/** 把值转成 pg 能接受的 JSONB 参数 */
function castValue(column, value) {
  if (value === undefined || value === null) return value;
  if (!JSONB_COLUMNS.has(column)) return value;
  if (typeof value === 'string') return value; // 已是 JSON 字符串
  return JSON.stringify(value);
}

/** PG row → 文档（驼峰字段，保留 _id） */
export function rowToDoc(row) {
  if (!row) return null;
  const out = {};
  for (const [k, v] of Object.entries(row)) {
    out[k === '_id' ? '_id' : camel(k)] = v;
  }
  return out;
}

/**
 * 创建一个 PG 模型。
 * @param {string} table 表名
 * @param {object} [opts]
 * @param {string[]} [opts.sensitive] 默认查询需剔除的字段（等价 select:false）
 */
export function createModel(table, opts = {}) {
  const sensitive = opts.sensitive || [];

  const strip = (doc, extra = []) => {
    if (!doc) return doc;
    // sensitive 配置可能是蛇形（password_hash）或驼峰（passwordHash），统一转驼峰匹配
    const drop = [...sensitive.map(camel), ...extra.map(camel)];
    if (!drop.length) return doc;
    const copy = { ...doc };
    for (const f of drop) delete copy[f];
    return copy;
  };

  const materialize = (rows, extra) =>
    Array.isArray(rows) ? rows.map((r) => strip(rowToDoc(r), extra)) : strip(rowToDoc(rows), extra);

  function chain(promise, extra = []) {
    const q = {
      lean: () => q,
      select: (s) => q,
      sort: () => q,
      limit: () => q,
      skip: () => q,
      then: (res, rej) => promise.then((v) => (res ? res(materialize(v, extra)) : materialize(v, extra)), rej),
      catch: (fn) => promise.catch(fn),
    };
    return q;
  }

  const model = {
    table,

    /** 返回数组（已 lean） */
    async find(filter = {}) {
      const { sql, values } = buildWhere(filter);
      const res = await query(`SELECT * FROM "${table}" WHERE ${sql}`, values);
      return materialize(res.rows);
    },

    /** 链式 find，支持 .lean()/.sort()/.limit() */
    findChain(filter = {}, o = {}) {
      const { sql, values } = buildWhere(filter);
      let q = `SELECT * FROM "${table}" WHERE ${sql}`;
      q += buildOrderBy(o.sort);
      if (o.limit) q += ` LIMIT ${Number(o.limit)}`;
      if (o.skip) q += ` OFFSET ${Number(o.skip)}`;
      return chain(query(q, values).then((r) => r.rows));
    },

    findOne(filter = {}) {
      const { sql, values } = buildWhere(filter);
      return chain(query(`SELECT * FROM "${table}" WHERE ${sql} LIMIT 1`, values).then((r) => r.rows[0] || null));
    },

    findById(id) {
      return model.findOne({ _id: id });
    },

    async countDocuments(filter = {}) {
      const { sql, values } = buildWhere(filter);
      const res = await query(`SELECT count(*)::int AS c FROM "${table}" WHERE ${sql}`, values);
      return res.rows[0]?.c || 0;
    },

    async distinct(field, filter = {}) {
      const { sql, values } = buildWhere(filter);
      const c = snake(field);
      const res = await query(
        `SELECT DISTINCT "${c}" AS v FROM "${table}" WHERE ${sql} AND "${c}" IS NOT NULL`,
        values,
      );
      return res.rows.map((r) => r.v);
    },

    async create(doc) {
      const full = { ...doc };
      if (!full._id) full._id = doc._id || newObjectId();

      const cols = [];
      const params = [full._id];
      const marks = ['$1'];
      let i = 2;
      for (const [k, v] of Object.entries(full)) {
        if (k === '_id') continue;
        const column = snake(k);
        cols.push(`"${column}"`);
        params.push(castValue(column, v));
        marks.push(`$${i}`);
        i += 1;
      }
      const res = await query(
        `INSERT INTO "${table}" (_id${cols.length ? ', ' + cols.join(', ') : ''}) VALUES (${marks.join(', ')}) RETURNING *`,
        params,
      );
      // insert 返回也要剔除敏感字段（create 的返回同样遵守 select:false 语义）
      return materialize(res.rows[0]);
    },

    async insertMany(docs) {
      const out = [];
      for (const d of docs) out.push(await model.create(d));
      return out;
    },

    // 单语句 UPDATE ... RETURNING 原子，等价 Mongo findOneAndUpdate
    async findOneAndUpdate(filter = {}, update = {}, o = {}) {
      const { setSql, setParams, nextIndex } = buildSet(update);
      const { sql, values } = buildWhere(filter, nextIndex);
      const res = await query(
        `UPDATE "${table}" SET ${setSql} WHERE ctid = (
           SELECT ctid FROM "${table}" WHERE ${sql} LIMIT 1
         ) RETURNING *`,
        [...setParams, ...values],
      );
      if (res.rows.length) return materialize(res.rows[0]);
      if (o.upsert) {
        const merged = {
          ...filter,
          ...(update.$set || {}),
          ...Object.fromEntries(Object.entries(update).filter(([k]) => !k.startsWith('$'))),
        };
        return model.create(merged);
      }
      return null;
    },

    async updateOne(filter = {}, update = {}) {
      const { setSql, setParams, nextIndex } = buildSet(update);
      const { sql, values } = buildWhere(filter, nextIndex);
      const res = await query(`UPDATE "${table}" SET ${setSql} WHERE ${sql}`, [...setParams, ...values]);
      return { matchedCount: res.rowCount, modifiedCount: res.rowCount };
    },

    async updateMany(filter = {}, update = {}) {
      const { setSql, setParams, nextIndex } = buildSet(update);
      const { sql, values } = buildWhere(filter, nextIndex);
      const res = await query(`UPDATE "${table}" SET ${setSql} WHERE ${sql}`, [...setParams, ...values]);
      return { matchedCount: res.rowCount, modifiedCount: res.rowCount };
    },

    async deleteOne(filter = {}) {
      const { sql, values } = buildWhere(filter);
      const res = await query(
        `DELETE FROM "${table}" WHERE ctid = (SELECT ctid FROM "${table}" WHERE ${sql} LIMIT 1)`,
        values,
      );
      return { deletedCount: res.rowCount };
    },

    async deleteMany(filter = {}) {
      const { sql, values } = buildWhere(filter);
      const res = await query(`DELETE FROM "${table}" WHERE ${sql}`, values);
      return { deletedCount: res.rowCount };
    },
  };

  return model;
}

/** 生成 UPDATE 的 SET 子句，支持 $set/$inc/直接字段 */
function buildSet(update = {}) {
  const sets = [];
  const params = [];
  let i = 1;

  const direct = Object.fromEntries(Object.entries(update).filter(([k]) => !k.startsWith('$')));
  for (const [k, v] of Object.entries({ ...direct, ...(update.$set || {}) })) {
    sets.push(`"${snake(k)}" = $${i}`);
    params.push(v);
    i += 1;
  }
  for (const [k, v] of Object.entries(update.$inc || {})) {
    const c = snake(k);
    sets.push(`"${c}" = COALESCE("${c}", 0) + $${i}`);
    params.push(v);
    i += 1;
  }
  return { setSql: sets.length ? sets.join(', ') : '"updated_at" = now()', setParams: params, nextIndex: i };
}
