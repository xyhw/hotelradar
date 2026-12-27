// 通用 PG 模型工厂：一次实现，26 张表复用
// 目标：提供与 Mongoose 同形的 API，让原有业务代码尽量少改
import { query, newObjectId, getJsonbColumns, getTableColumns, castJsonb } from './connection.mjs';
import { buildWhere, buildOrderBy, excludedFields } from './queryBuilder.mjs';
import { translatePipeline } from './aggregate.mjs';

// 表是否有指定列（缓存，避免每次 save() 都查元数据）
const columnCache = new Map();
async function hasColumn(table, column) {
  const key = `${table}.${column}`;
  if (columnCache.has(key)) return columnCache.get(key);
  try {
    const res = await query(
      `SELECT 1 FROM information_schema.columns
        WHERE table_schema='public' AND table_name=$1 AND column_name=$2 LIMIT 1`,
      [table, column],
    );
    const ok = res.rows.length > 0;
    columnCache.set(key, ok);
    return ok;
  } catch {
    return false;
  }
}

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
  // 字段默认值（对齐 Mongoose schema 的 default）：create() 时对“未提供(undefined)”的字段
  // 套用默认值。值可以是字面量，也可以是函数（函数在每次 create 时求值，如 Date.now）。
  // 这样未显式设置 queuedAt 等字段时不会落 NULL，避免撞 NOT NULL / 把时间戳写进 INTEGER。
  const defaults = opts.defaults || {};
  // 惰性默认值加载器（异步，仅首次 create 时调用并缓存）：用于从同名 Mongoose 模型派生默认值，
  // 避免 models.mjs 反向静态 import models/*（会与模型的 DB 驱动切换形成 ESM 循环依赖）。
  const defaultsLoader = opts.defaultsLoader || null;
  let _loadedDefaults = null;
  const getDefaults = async () => {
    if (_loadedDefaults) return _loadedDefaults;
    let merged = { ...defaults };
    if (defaultsLoader) {
      try {
        const extraDefaults = await defaultsLoader();
        merged = { ...merged, ...(extraDefaults || {}) };
      } catch (e) {
        // 派生失败不应阻断写入（退化为纯列默认值）
        console.error(`[pg-adapter] ${table} 默认值派生失败:`, e?.message || e);
      }
    }
    _loadedDefaults = merged;
    return merged;
  };

  const strip = (doc, extra = []) => {
    if (!doc) return doc;
    // 包含模式：'a b c' 只保留这些字段（附 _id）
    // 但注意 '+field' 表示“额外包含敏感字段”，不是“只留这些字段”
    const include = extra.find((e) => e && typeof e === 'object' && Array.isArray(e.__include) && !e.__plus);
    const plusFields = extra
      .filter((e) => e && typeof e === 'object' && Array.isArray(e.__include) && e.__plus)
      .flatMap((e) => e.__include.map(camel));
    if (include) {
      const keep = new Set(['_id', ...include.__include.map(camel), ...plusFields]);
      const picked = {};
      for (const [k, v] of Object.entries(doc)) if (keep.has(k)) picked[k] = v;
      return picked;
    }
    // '+secretField'：仅取消该字段的敏感剔除，其余字段全保留（Mongo 语义）
    // sensitive 配置可能是蛇形（password_hash）或驼峰（passwordHash），统一转驼峰匹配
    const flags = extra.filter((e) => typeof e === 'string');
    const drop = [...sensitive.map(camel), ...flags.map(camel)]
      .filter((f) => !plusFields.includes(f));
    if (!drop.length) return doc;
    const copy = { ...doc };
    for (const f of drop) delete copy[f];
    return copy;
  };

  const withMethods = (doc) => {
    if (!doc) return doc;
    // toObject / toJSON：Mongoose 文档自带，业务里有直接调用（如 {...x.toObject()}）。
    // PG 文档本身即纯对象，返回浅拷贝的普通对象即可（去掉不可枚举的 save 等方法）。
    const plain = () => ({ ...doc });
    if (!Object.prototype.hasOwnProperty.call(doc, 'toObject')) {
      Object.defineProperty(doc, 'toObject', { value: plain, enumerable: false, configurable: true });
    }
    if (!Object.prototype.hasOwnProperty.call(doc, 'toJSON')) {
      Object.defineProperty(doc, 'toJSON', { value: plain, enumerable: false, configurable: true });
    }
    // 注入 save()：Mongoose 文档的实例方法，业务代码大量使用
    // （如 item.competitorHotels = xxx; await item.save()）。
    // PG 返回纯对象没有该方法，这里补一个等价的实现：
    // 取当前对象所有可枚举字段，按 _id 更新回表。
    if (!Object.prototype.hasOwnProperty.call(doc, 'save')) {
      Object.defineProperty(doc, 'save', {
        value: async function save() {
          const id = this._id;
          if (!id) throw new Error('save() 需要 _id');
          const jsonbSet = await getJsonbColumns(table);
          const tableColumns = await getTableColumns(table);
          const sets = [];
          const params = [];
          let i = 1;
          for (const [k, v] of Object.entries(this)) {
            if (k === '_id' || typeof v === 'function') continue;
            // createdAt/updatedAt 由数据库维护，不参与 SET（否则与下方 now() 重复赋值）
            if (k === 'createdAt' || k === 'updatedAt') continue;
            const column = snake(k);
            if (!tableColumns.has(column)) continue;
            sets.push(`"${column}" = $${i}`);
            params.push(castJsonb(column, v, jsonbSet));
            i += 1;
          }
          // 有 updated_at 列的表自动刷新（迁移后所有表都有）
          const hasUpdatedAt = await hasColumn(table, 'updated_at');
          if (hasUpdatedAt && sets.length) sets.push(`"updated_at" = now()`);
          if (!sets.length) return this;
          params.push(id);
          await query(`UPDATE "${table}" SET ${sets.join(', ')} WHERE "_id" = $${i}`, params);
          return this;
        },
        enumerable: false,
        configurable: true,
      });
    }
    // 注入 deleteOne()：Mongoose 文档实例方法（业务里如 doc.deleteOne()），PG 纯对象需补齐。
    if (!Object.prototype.hasOwnProperty.call(doc, 'deleteOne')) {
      Object.defineProperty(doc, 'deleteOne', {
        value: async function deleteOne() {
          const id = this._id;
          if (!id) return { deletedCount: 0 };
          const r = await query(`DELETE FROM "${table}" WHERE "_id" = $1`, [id]);
          return { deletedCount: r.rowCount || 0 };
        },
        enumerable: false,
        configurable: true,
      });
    }
    if (!Object.keys(methods).length) return doc;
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
          const plusFields = parts.filter((p) => p.startsWith('+')).map((p) => p.slice(1));
          const includes = parts.filter((p) => !p.startsWith('-') && !p.startsWith('+'));
          if (excludes.length) extra.push(...excludes);
          // '+x' 只取消敏感剔除，不限制其它字段
          if (plusFields.length) {
            extra.push({ __include: plusFields.map((f) => f.split('.')[0]), __plus: true });
          }
          // 普通包含（'a b c'）才做字段裁剪
          if (includes.length) {
            extra.push({ __include: includes.map((f) => f.split('.')[0]) });
          }
        } else if (s && typeof s === 'object') {
          const entries = Object.entries(s);
          const includes = entries.filter(([, v]) => v).map(([k]) => k.split('.')[0]);
          const excludes = entries.filter(([, v]) => !v).map(([k]) => k.split('.')[0]);
          if (includes.length) extra.push({ __include: [...new Set(includes)] });
          else if (excludes.length) extra.push(...new Set(excludes));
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

  function applyQueryOptions(q, projection, options = {}) {
    const proj = projection ?? options?.projection;
    if (typeof proj === 'string') {
      q.select(proj);
    } else if (proj && typeof proj === 'object') {
      const entries = Object.entries(proj);
      const includes = entries.filter(([, v]) => v).map(([k]) => k.split('.')[0]);
      const excludes = entries.filter(([, v]) => !v).map(([k]) => k.split('.')[0]);
      if (includes.length) q.select([...new Set(includes)].join(' '));
      else if (excludes.length) q.select([...new Set(excludes)].map((f) => `-${f}`).join(' '));
    }
    if (options?.sort) q.sort(options.sort);
    if (options?.limit) q.limit(options.limit);
    if (options?.skip) q.skip(options.skip);
    return q;
  }

  const model = {
    table,

    /** 返回可链式对象，本身可 await（等价 Mongoose find） */
    find(filter = {}, projection = null, options = {}) {
      const q = lazy(async (o) => {
        const jsonbSet = await getJsonbColumns(table);
        const { sql, values } = buildWhere(filter, 1, jsonbSet);
        let s = `SELECT * FROM "${table}" WHERE ${sql}`;
        s += buildOrderBy(o.sort);
        if (o.limit) s += ` LIMIT ${Number(o.limit)}`;
        if (o.skip) s += ` OFFSET ${Number(o.skip)}`;
        const r = await query(s, values);
        return r.rows;
      });
      return applyQueryOptions(q, projection, options);
    },

    /** 显式取数组（部分旧代码直接 await find，chain 的 then 已兼容） */
    async findMany(filter = {}) {
      const jsonbSet = await getJsonbColumns(table);
      const { sql, values } = buildWhere(filter, 1, jsonbSet);
      const res = await query(`SELECT * FROM "${table}" WHERE ${sql}`, values);
      return materialize(res.rows);
    },

    findOne(filter = {}, projection = null, options = {}) {
      const q = lazy(async (o) => {
        const jsonbSet = await getJsonbColumns(table);
        const { sql, values } = buildWhere(filter, 1, jsonbSet);
        let s = `SELECT * FROM "${table}" WHERE ${sql}`;
        s += buildOrderBy(o.sort);
        s += ' LIMIT 1';
        const r = await query(s, values);
        return r.rows[0] || null;
      });
      return applyQueryOptions(q, projection, options);
    },

    findById(id, projection = null, options = {}) {
      return model.findOne({ _id: id }, projection, options);
    },

    findByIdAndUpdate(id, update = {}, o = {}) {
      return model.findOneAndUpdate({ _id: id }, update, o);
    },

    findOneAndDelete(filter = {}, options = {}) {
      const promise = (async () => {
        const jsonbSet = await getJsonbColumns(table);
        const { sql, values } = buildWhere(filter, 1, jsonbSet);
        const orderBy = buildOrderBy(options?.sort);
        const res = await query(
          `DELETE FROM "${table}" WHERE ctid = (
             SELECT ctid FROM "${table}" WHERE ${sql}${orderBy} LIMIT 1
           ) RETURNING *`,
          values,
        );
        return materialize(res.rows[0] || null);
      })();
      promise.lean = () => promise;
      return promise;
    },

    findByIdAndDelete(id) {
      return model.findOneAndDelete({ _id: id });
    },

    async countDocuments(filter = {}) {
      const jsonbSet = await getJsonbColumns(table);
      const { sql, values } = buildWhere(filter, 1, jsonbSet);
      const res = await query(`SELECT count(*)::int AS c FROM "${table}" WHERE ${sql}`, values);
      return res.rows[0]?.c || 0;
    },

    // 等价 mongoose Model.exists(filter)：命中返回 { _id }，否则 null。
    async exists(filter = {}) {
      const jsonbSet = await getJsonbColumns(table);
      const { sql, values } = buildWhere(filter, 1, jsonbSet);
      const res = await query(`SELECT _id FROM "${table}" WHERE ${sql} LIMIT 1`, values);
      return res.rows.length ? { _id: res.rows[0]._id } : null;
    },

    // 最小可用 bulkWrite：支持 insertOne / updateOne(含 upsert) / updateMany / deleteOne / deleteMany / replaceOne。
    // 逐条执行并汇总计数；未识别操作静默跳过（与 Mongo 容错语义接近）。
    async bulkWrite(operations = [], _opts = {}) {
      let matchedCount = 0, modifiedCount = 0, upsertedCount = 0, deletedCount = 0, insertedCount = 0;
      for (const op of operations) {
        if (op?.insertOne?.document) {
          await model.create(op.insertOne.document);
          insertedCount += 1;
        } else if (op?.updateOne) {
          const { filter = {}, update = {}, upsert = false } = op.updateOne;
          const existed = await model.findOne(filter);
          if (existed) {
            const r = await model.updateOne(filter, update);
            matchedCount += r.matchedCount || 0;
            modifiedCount += r.modifiedCount || 0;
          } else if (upsert) {
            await model.create(buildUpsertDoc(filter, update));
            upsertedCount += 1;
          }
        } else if (op?.updateMany) {
          const r = await model.updateMany(op.updateMany.filter || {}, op.updateMany.update || {});
          matchedCount += r.matchedCount || 0;
          modifiedCount += r.modifiedCount || 0;
        } else if (op?.replaceOne) {
          const { filter = {}, replacement = {}, upsert = false } = op.replaceOne;
          const existed = await model.findOne(filter);
          if (existed) {
            const r = await model.updateOne(filter, { $set: replacement });
            matchedCount += r.matchedCount || 0;
            modifiedCount += r.modifiedCount || 0;
          } else if (upsert) {
            await model.create({ ...filter, ...replacement });
            upsertedCount += 1;
          }
        } else if (op?.deleteOne) {
          const r = await model.deleteOne(op.deleteOne.filter || {});
          deletedCount += r.deletedCount || 0;
        } else if (op?.deleteMany) {
          const r = await model.deleteMany(op.deleteMany.filter || {});
          deletedCount += r.deletedCount || 0;
        }
      }
      return { matchedCount, modifiedCount, upsertedCount, deletedCount, insertedCount };
    },

    async distinct(field, filter = {}) {
      const jsonbSet = await getJsonbColumns(table);
      const { sql, values } = buildWhere(filter, 1, jsonbSet);
      const c = snake(field);
      const res = await query(
        `SELECT DISTINCT "${c}" AS v FROM "${table}" WHERE ${sql} AND "${c}" IS NOT NULL`,
        values,
      );
      return res.rows.map((r) => r.v);
    },

    async create(doc) {
      if (Array.isArray(doc)) {
        const out = [];
        for (const item of doc) out.push(await model.create(item));
        return out;
      }
      const full = { ...doc };
      // 套用 schema 默认值：仅对未提供(undefined)的键补默认值；显式传入的值（含 null）保持不变。
      const effectiveDefaults = await getDefaults();
      for (const [k, dv] of Object.entries(effectiveDefaults)) {
        if (full[k] === undefined) {
          full[k] = typeof dv === 'function' ? dv() : (dv && typeof dv === 'object' ? structuredClone(dv) : dv);
        }
      }
      if (!full._id) full._id = doc._id || newObjectId();
      const jsonbSet = await getJsonbColumns(table);
      const tableColumns = await getTableColumns(table);

      const cols = [];
      const params = [full._id];
      const marks = ['$1'];
      let i = 2;
      for (const [k, v] of Object.entries(full)) {
        if (k === '_id') continue;
        // 对齐 Mongo 语义：值为 undefined（未提供）时不写该列，让 PG 走列默认值；
        // 否则 node-postgres 会把 undefined 序列化成 NULL，撞上 NOT NULL 约束。
        // 显式 null 仍写入（与 Mongo save null 一致）。
        if (v === undefined) continue;
        const column = snake(k);
        if (!tableColumns.has(column)) continue;
        cols.push(`"${column}"`);
        params.push(castJsonb(column, v, jsonbSet));
        marks.push(`$${i}`);
        i += 1;
      }
      const res = await query(
        `INSERT INTO "${table}" (_id${cols.length ? ', ' + cols.join(', ') : ''}) VALUES (${marks.join(', ')}) RETURNING *`,
        params,
      );
      // 对齐 Mongoose：create 返回完整文档（select:false 只影响查询投影）
      return withMethods(rowToDoc(res.rows[0]));
    },

    async insertMany(docs) {
      const out = [];
      for (const d of docs) out.push(await model.create(d));
      return out;
    },

    // 单语句 UPDATE ... RETURNING 原子，等价 Mongo findOneAndUpdate
    findOneAndUpdate(filter = {}, update = {}, o = {}) {
      const promise = (async () => {
        const { setSql, setParams, nextIndex } = await buildSet(update, table);
        const jsonbSet = await getJsonbColumns(table);
        const { sql, values } = buildWhere(filter, nextIndex, jsonbSet);
        const orderBy = buildOrderBy(o?.sort);
        const res = await query(
          `UPDATE "${table}" SET ${setSql} WHERE ctid = (
             SELECT ctid FROM "${table}" WHERE ${sql}${orderBy} LIMIT 1
           ) RETURNING *`,
          [...setParams, ...values],
        );
        if (res.rows.length) return materialize(res.rows[0]);
        if (o.upsert) {
          return model.create(buildUpsertDoc(filter, update));
        }
        return null;
      })();
      promise.lean = () => promise;
      return promise;
    },

    async updateOne(filter = {}, update = {}, o = {}) {
      const { setSql, setParams, nextIndex } = await buildSet(update, table);
      const jsonbSet = await getJsonbColumns(table);
      const { sql, values } = buildWhere(filter, nextIndex, jsonbSet);
      const res = await query(`UPDATE "${table}" SET ${setSql} WHERE ${sql}`, [...setParams, ...values]);
      if ((res.rowCount || 0) === 0 && o?.upsert) {
        const created = await model.create(buildUpsertDoc(filter, update));
        return { matchedCount: 0, modifiedCount: 0, upsertedCount: 1, upsertedId: created._id };
      }
      return { matchedCount: res.rowCount, modifiedCount: res.rowCount, upsertedCount: 0 };
    },

    async updateMany(filter = {}, update = {}) {
      const { setSql, setParams, nextIndex } = await buildSet(update, table);
      const jsonbSet = await getJsonbColumns(table);
      const { sql, values } = buildWhere(filter, nextIndex, jsonbSet);
      const res = await query(`UPDATE "${table}" SET ${setSql} WHERE ${sql}`, [...setParams, ...values]);
      return { matchedCount: res.rowCount, modifiedCount: res.rowCount };
    },

    async deleteOne(filter = {}) {
      const jsonbSet = await getJsonbColumns(table);
      const { sql, values } = buildWhere(filter, 1, jsonbSet);
      const res = await query(
        `DELETE FROM "${table}" WHERE ctid = (SELECT ctid FROM "${table}" WHERE ${sql} LIMIT 1)`,
        values,
      );
      return { deletedCount: res.rowCount };
    },

    async deleteMany(filter = {}) {
      const jsonbSet = await getJsonbColumns(table);
      const { sql, values } = buildWhere(filter, 1, jsonbSet);
      const res = await query(`DELETE FROM "${table}" WHERE ${sql}`, values);
      return { deletedCount: res.rowCount };
    },

    /**
     * 聚合管道。支持常用 stage；遇到未支持表达式会抛错，
     * 调用方据此降级或改用专用查询（绝不静默返回错误数据）。
     */
    async aggregate(pipeline = []) {
      const jsonbSet = await getJsonbColumns(table);
      const { sql, values } = translatePipeline(table, pipeline, jsonbSet);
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
  if (Array.isArray(update)) {
    throw new Error('PG 适配层暂不支持聚合管道更新（请改用显式字段更新）');
  }
  const sets = [];
  const params = [];
  let i = 1;
  const jsonbSet = table ? await getJsonbColumns(table) : null;
  const tableColumns = table ? await getTableColumns(table) : null;
  const nestedJsonbSets = new Map();

  const direct = Object.fromEntries(Object.entries(update).filter(([k]) => !k.startsWith('$')));
  for (const [k, v] of Object.entries({ ...direct, ...(update.$set || {}) })) {
    // 对齐 Mongo：undefined（未提供）不 SET，避免被序列化成 NULL 覆盖列默认值/触发 NOT NULL。
    if (v === undefined) continue;
    if (k.includes('.')) {
      const parts = k.split('.');
      if (!parts.every((p) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(p))) continue;
      const column = snake(parts[0]);
      if (!tableColumns || !tableColumns.has(column) || !jsonbSet || !jsonbSet.has(column)) continue;
      if (!nestedJsonbSets.has(column)) nestedJsonbSets.set(column, []);
      nestedJsonbSets.get(column).push({ path: parts.slice(1), value: v });
      continue;
    }
    const column = snake(k);
    if (tableColumns && !tableColumns.has(column)) continue;
    sets.push(`"${column}" = $${i}`);
    // JSONB 列的对象/数组必须先 JSON.stringify，否则 pg 报 invalid input syntax for type json
    params.push(castJsonb(column, v, jsonbSet));
    i += 1;
  }
  for (const [column, items] of nestedJsonbSets) {
    let expr = `COALESCE("${column}", '{}'::jsonb)`;
    for (const item of items) {
      params.push(item.path);
      params.push(JSON.stringify(item.value));
      expr = `jsonb_set(${expr}, $${i}::text[], $${i + 1}::jsonb, true)`;
      i += 2;
    }
    sets.push(`"${column}" = ${expr}`);
  }
  for (const [k, value] of Object.entries(update.$unset || {})) {
    if (value === undefined) continue;
    const column = snake(k);
    if (tableColumns && !tableColumns.has(column)) continue;
    sets.push(`"${column}" = NULL`);
  }
  for (const [k, v] of Object.entries(update.$inc || {})) {
    const c = snake(k);
    if (tableColumns && !tableColumns.has(c)) continue;
    sets.push(`"${c}" = COALESCE("${c}", 0) + $${i}`);
    params.push(v);
    i += 1;
  }
  return { setSql: sets.length ? sets.join(', ') : '"updated_at" = now()', setParams: params, nextIndex: i };
}

function isOperatorObject(value) {
  return Boolean(
    value
    && typeof value === 'object'
    && !Array.isArray(value)
    && !(value instanceof Date)
    && Object.keys(value).some((key) => key.startsWith('$')),
  );
}

function setNested(target, path, value) {
  const parts = String(path).split('.');
  let cur = target;
  for (let i = 0; i < parts.length - 1; i++) {
    if (!cur[parts[i]] || typeof cur[parts[i]] !== 'object' || Array.isArray(cur[parts[i]])) {
      cur[parts[i]] = {};
    }
    cur = cur[parts[i]];
  }
  cur[parts[parts.length - 1]] = value;
}

function getNested(target, path) {
  let cur = target;
  for (const part of String(path).split('.')) {
    if (cur == null || typeof cur !== 'object') return undefined;
    cur = cur[part];
  }
  return cur;
}

/** 构造 upsert 插入文档：合并 filter 等值条件、$set/$setOnInsert、直接字段与 $inc 初值 */
function buildUpsertDoc(filter = {}, update = {}) {
  const doc = {};
  for (const [key, value] of Object.entries(filter || {})) {
    if (key.startsWith('$') || value === undefined || isOperatorObject(value)) continue;
    doc[key] = value;
  }
  const flat = {
    ...Object.fromEntries(Object.entries(update || {}).filter(([key]) => !key.startsWith('$'))),
    ...(update?.$set || {}),
    ...(update?.$setOnInsert || {}),
  };
  for (const [key, value] of Object.entries(flat)) {
    if (value === undefined) continue;
    setNested(doc, key, value);
  }
  for (const [key, value] of Object.entries(update?.$inc || {})) {
    const current = Number(getNested(doc, key)) || 0;
    setNested(doc, key, current + Number(value));
  }
  return doc;
}
