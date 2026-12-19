// 通用 PG 模型工厂：一次实现，26 张表复用
// 目标：提供与 Mongoose 同形的 API，让原有业务代码尽量少改
import { query, newObjectId, getJsonbColumns, castJsonb } from './connection.mjs';
import { buildWhere, buildOrderBy, excludedFields } from './queryBuilder.mjs';
import { translatePipeline } from './aggregate.mjs';

const snake = (f) => f.replace(/[A-Z]/g, (c) => '_' + c.toLowerCase());
const camel = (f) => f.replace(/_([a-z])/g, (_, c) => c.toUpperCase());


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
  // 实例方法：Mongo 文档自带这些方法，PG 返回纯对象需一并挂上，
  // 否则业务代码调用 user.isPlanActive() 会抛 TypeError。
  const methods = opts.methods || {};

  const strip = (doc, extra = []) => {
    if (!doc) return doc;
    // 包含模式：'a b c' 只保留这些字段（附 _id）
    const include = extra.find((e) => e && typeof e === 'object' && Array.isArray(e.__include));
    if (include) {
      const keep = new Set(['_id', ...include.__include.map(camel)]);
      const picked = {};
      for (const [k, v] of Object.entries(doc)) if (keep.has(k)) picked[k] = v;
      return picked;
    }
    // sensitive 配置可能是蛇形（password_hash）或驼峰（passwordHash），统一转驼峰匹配
    const flags = extra.filter((e) => typeof e === 'string');
    const drop = [...sensitive.map(camel), ...flags.map(camel)];
    if (!drop.length) return doc;
    const copy = { ...doc };
    for (const f of drop) delete copy[f];
    return copy;
  };

  const withMethods = (doc) => {
    if (!doc || !Object.keys(methods).length) return doc;
    for (const [name, fn] of Object.entries(methods)) {
      // 用 defineProperty 避免被序列化进 JSON 响应
      Object.defineProperty(doc, name, {
        value: fn.bind(doc),
        enumerable: false,
        configurable: true,
      });
    }
    return doc;
  };

  const materialize = (rows, extra) =>
    Array.isArray(rows)
      ? rows.map((r) => withMethods(strip(rowToDoc(r), extra)))
      : withMethods(strip(rowToDoc(rows), extra));

  /**
   * 惰性链式查询：.sort/.limit/.skip/.select 先累积，await 时才真正执行 SQL。
   * @param {(opts) => Promise} executor 接收 {sort, limit, skip}，返回行数据
   */
  function lazy(executor) {
    const opts = { sort: null, limit: 0, skip: 0 };
    const extra = [];
    let promise = null;

    const run = () => {
      if (!promise) promise = executor(opts).then((rows) => materialize(rows, extra));
      return promise;
    };

    const q = {
      lean: () => q,
      select: (s) => {
        if (typeof s === 'string') {
          const parts = s.split(/\s+/).filter(Boolean);
          // Mongo 语义：'+field' 表示显式包含（用于 select:false 的字段），
          // 这里等同于普通包含；'-field' 为排除。
          const excludes = parts.filter((p) => p.startsWith('-')).map((p) => p.slice(1));
          const includes = parts
            .filter((p) => !p.startsWith('-'))
            .map((p) => (p.startsWith('+') ? p.slice(1) : p));
          if (excludes.length) extra.push(...excludes);
          if (includes.length) extra.push({ __include: includes });
        }
        return q;
      },
      sort: (s) => { opts.sort = s; return q; },
      limit: (n) => { opts.limit = Number(n) || 0; return q; },
      skip: (n) => { opts.skip = Number(n) || 0; return q; },
      then: (res, rej) => run().then(res, rej),
      catch: (fn) => run().catch(fn),
    };
    return q;
  }

  const model = {
    table,

    /** 返回可链式对象，本身可 await（等价 Mongoose find） */
    find(filter = {}) {
      const { sql, values } = buildWhere(filter);
      return lazy(async (o) => {
        let s = `SELECT * FROM "${table}" WHERE ${sql}`;
        s += buildOrderBy(o.sort);
        if (o.limit) s += ` LIMIT ${Number(o.limit)}`;
        if (o.skip) s += ` OFFSET ${Number(o.skip)}`;
        const r = await query(s, values);
        return r.rows;
      });
    },

    /** 显式取数组（部分旧代码直接 await find，chain 的 then 已兼容） */
    async findMany(filter = {}) {
      const { sql, values } = buildWhere(filter);
      const res = await query(`SELECT * FROM "${table}" WHERE ${sql}`, values);
      return materialize(res.rows);
    },

    findOne(filter = {}) {
      const { sql, values } = buildWhere(filter);
      return lazy(async (o) => {
        let s = `SELECT * FROM "${table}" WHERE ${sql}`;
        s += buildOrderBy(o.sort);
        s += ' LIMIT 1';
        const r = await query(s, values);
        return r.rows[0] || null;
      });
    },

    findById(id) {
      return model.findOne({ _id: id });
    },

    async findByIdAndUpdate(id, update = {}, o = {}) {
      return model.findOneAndUpdate({ _id: id }, update, o);
    },

    async findOneAndDelete(filter = {}) {
      const { sql, values } = buildWhere(filter);
      const res = await query(
        `DELETE FROM "${table}" WHERE ctid = (SELECT ctid FROM "${table}" WHERE ${sql} LIMIT 1) RETURNING *`,
        values,
      );
      return materialize(res.rows[0] || null);
    },

    async findByIdAndDelete(id) {
      return model.findOneAndDelete({ _id: id });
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
      const jsonbSet = await getJsonbColumns(table);

      const cols = [];
      const params = [full._id];
      const marks = ['$1'];
      let i = 2;
      for (const [k, v] of Object.entries(full)) {
        if (k === '_id') continue;
        const column = snake(k);
        cols.push(`"${column}"`);
        params.push(castJsonb(column, v, jsonbSet));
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
      const { setSql, setParams, nextIndex } = await buildSet(update, table);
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
      const { setSql, setParams, nextIndex } = await buildSet(update, table);
      const { sql, values } = buildWhere(filter, nextIndex);
      const res = await query(`UPDATE "${table}" SET ${setSql} WHERE ${sql}`, [...setParams, ...values]);
      return { matchedCount: res.rowCount, modifiedCount: res.rowCount };
    },

    async updateMany(filter = {}, update = {}) {
      const { setSql, setParams, nextIndex } = await buildSet(update, table);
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

    /**
     * 聚合管道。支持常用 stage；遇到未支持表达式会抛错，
     * 调用方据此降级或改用专用查询（绝不静默返回错误数据）。
     */
    async aggregate(pipeline = []) {
      const { sql, values } = translatePipeline(table, pipeline);
      const res = await query(sql, values);
      return res.rows.map((r) => {
        // 聚合结果的列名已是 snake，转回驼峰；_id 保持
        const out = {};
        for (const [k, v] of Object.entries(r)) {
          // PG 的 count/sum 默认返回字符串（bigint / numeric），转成 number 与 Mongo 一致
          let val = v;
          if (typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v)) {
            const n = Number(v);
            if (Number.isSafeInteger(n) || Number.isFinite(n)) val = n;
          }
          out[k === '_id' ? '_id' : camel(k)] = val;
        }
        return out;
      });
    },
  };

  return model;
}

/** 生成 UPDATE 的 SET 子句，支持 $set/$inc/直接字段 */
async function buildSet(update = {}, table) {
  const sets = [];
  const params = [];
  let i = 1;
  const jsonbSet = table ? await getJsonbColumns(table) : null;

  const direct = Object.fromEntries(Object.entries(update).filter(([k]) => !k.startsWith('$')));
  for (const [k, v] of Object.entries({ ...direct, ...(update.$set || {}) })) {
    const column = snake(k);
    sets.push(`"${column}" = $${i}`);
    // JSONB 列的对象/数组必须先 JSON.stringify，否则 pg 报 invalid input syntax for type json
    params.push(castJsonb(column, v, jsonbSet));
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
