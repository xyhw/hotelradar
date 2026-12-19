// Mongoose 聚合管道 → SQL 翻译器
// 支持最常见的 stage 组合；遇到无法安全翻译的表达式会抛错，
// 由调用方决定降级策略（绝不静默返回错误数据）。
import { toSnake, buildWhere } from './queryBuilder.mjs';

const snake = (f) => f.replace(/[A-Z]/g, (c) => '_' + c.toLowerCase());
const snakePath = (p) => p.replace(/^\$/, '').split('.').map(snake).join('.');

// $unwind 之后，原数组字段的引用需改为展开别名 _unw.elem
function fieldRef(path, unwindPath) {
  const raw = path.replace(/^\$/, '');
  if (unwindPath && (raw === unwindPath || raw.startsWith(unwindPath + '.'))) {
    const rest = raw.slice(unwindPath.length).replace(/^\./, '');
    if (!rest) return '_unw.elem';
    return `_unw.elem#>>'{${rest.split('.').join(',')}}'`;
  }
  return `"${snakePath(path)}"`;
}

/** 把 Mongo 表达式翻译成 SQL 片段 */
function expr(node, alias) {
  if (typeof node === 'string') {
    if (node.startsWith('$')) return fieldRef(node, alias?.__unwindPath);
    return `'${node.replace(/'/g, "''")}'`;
  }
  if (typeof node === 'number') return String(node);
  if (typeof node === 'boolean') return node ? 'TRUE' : 'FALSE';
  if (node === null) return 'NULL';
  if (Array.isArray(node)) return `(${node.map((n) => expr(n, alias)).join(', ')})`;

  const [op, arg] = Object.entries(node)[0] || [];
  const a = (x) => expr(x, alias);

  switch (op) {
    case '$ifNull': return `COALESCE(${a(arg[0])}, ${a(arg[1])})`;
    case '$sum': return Array.isArray(arg) ? `(${arg.map(a).join(' + ')})` : `SUM(${a(arg)})`;
    case '$avg': return `AVG(${a(arg)})`;
    case '$max': return `MAX(${a(arg)})`;
    case '$min': return `MIN(${a(arg)})`;
    case '$addToSet': return `jsonb_agg(DISTINCT ${a(arg)})`;
    case '$push': return `jsonb_agg(${a(arg)})`;
    // $first/$last 必须尊重前置 $sort 的顺序：
    //   first → array_agg(... ORDER BY <sort> ASC)[1]
    //   last  → array_agg(... ORDER BY <sort> ASC)[count]
    // 由 translatePipeline 在遇到 $sort 时把排序表达式注入 ctx。
    case '$first': {
      const ord = alias && alias.__orderExpr ? ` ORDER BY ${alias.__orderExpr}` : '';
      return `((array_agg(${a(arg)}${ord}))[1])`;
    }
    case '$last': {
      // 不能嵌套聚合函数 cardinality(array_agg(...))；
      // 用 DESC 排序取 [1] 等价于 ASC 排序取最后一项。
      const descOrd = alias && alias.__orderExpr
        ? ` ORDER BY ${alias.__orderExpr.split(', ').map((p) => p.replace(/ ASC$/, ' DESC')).join(', ')}`
        : '';
      return `((array_agg(${a(arg)}${descOrd}))[1])`;
    }
    case '$size': return `jsonb_array_length(${a(arg)})`;
    case '$eq': return `(${a(arg[0])} = ${a(arg[1])})`;
    case '$ne': return `(${a(arg[0])} IS DISTINCT FROM ${a(arg[1])})`;
    case '$gt': return `(${a(arg[0])} > ${a(arg[1])})`;
    case '$gte': return `(${a(arg[0])} >= ${a(arg[1])})`;
    case '$lt': return `(${a(arg[0])} < ${a(arg[1])})`;
    case '$lte': return `(${a(arg[0])} <= ${a(arg[1])})`;
    case '$and': return `(${arg.map(a).join(' AND ')})`;
    case '$or': return `(${arg.map(a).join(' OR ')})`;
    case '$not': return `(NOT ${a(arg)})`;
    case '$in': return `(${a(arg[0])} IN (${arg[1].map(a).join(', ')}))`;
    case '$cond':
      // $cond: [cond, then, else] 或 { if, then, else }
      if (Array.isArray(arg)) return `(CASE WHEN ${a(arg[0])} THEN ${a(arg[1])} ELSE ${a(arg[2])} END)`;
      return `(CASE WHEN ${a(arg.if)} THEN ${a(arg.then)} ELSE ${a(arg.else)} END)`;
    case '$regexMatch':
      return `(${a(arg.input)} ~* ${a(arg.regex)}${arg.options ? '' : ''})`;
    case '$toString': return `(${a(arg)}::text)`;
    case '$toLower': return `lower(${a(arg)})`;
    case '$multiply': return `(${arg.map(a).join(' * ')})`;
    case '$divide': return `(${a(arg[0])} / NULLIF(${a(arg[1])}, 0))`;
    case '$subtract': return `(${a(arg[0])} - ${a(arg[1])})`;
    case '$add': return `(${arg.map(a).join(' + ')})`;
    default:
      throw new Error(`聚合表达式暂未支持: ${op}`);
  }
}

/**
 * 把聚合管道翻译为 SQL。
 * @param {string} table
 * @param {Array} pipeline
 * @returns {{ sql: string, values: any[] }}
 */
export function translatePipeline(table, pipeline) {
  let where = 'TRUE';
  let groupBy = null;
  let having = null;
  let select = null;
  let order = '';
  let limit = '';
  // $first/$last 需要尊重 $group 之前的 $sort 顺序（Mongo 语义）
  let preSortExpr = null;
  let unwindJson = null;
  const values = [];
  let idx = 1;

  for (const stage of pipeline) {
    const [op, arg] = Object.entries(stage)[0] || [];

    if (op === '$unwind') {
      // $unwind: '$rooms' 或 { path: '$rooms', preserveNullAndEmptyArrays }
      const path = typeof arg === 'string' ? arg : arg?.path;
      const preserve = typeof arg === 'object' && arg?.preserveNullAndEmptyArrays;
      if (!path) throw new Error('$unwind 缺少 path');
      unwindJson = {
        path: snakePath(path),
        raw: path.replace(/^\$/, ''),
        preserve: Boolean(preserve),
      };
      continue;
    }

    if (op === '$match') {
      const built = buildWhere(arg, idx);
      where = where === 'TRUE' ? built.sql : `(${where}) AND (${built.sql})`;
      values.push(...built.values);
      idx += built.values.length;
      continue;
    }

    if (op === '$group') {
      const fields = [];
      const groups = [];
      const ctx = {
        __orderExpr: preSortExpr,
        __unwindPath: unwindJson ? unwindJson.raw : null,
      };
      for (const [k, v] of Object.entries(arg)) {
        if (k === '_id') {
          if (v === null) continue;
          // 复合 _id：{ signal: '$reasonSignals', feedback: '$feedback' }
          // 翻译为 jsonb_build_object，保持返回结构与其他分支一致（对象）
          if (v && typeof v === 'object' && !Array.isArray(v) && !Object.keys(v).some((x) => x.startsWith('$'))) {
            const pairs = [];
            for (const [subK, subV] of Object.entries(v)) {
              pairs.push(`'${subK}', ${expr(subV, ctx)}`);
            }
            const sql = `jsonb_build_object(${pairs.join(', ')})`;
            fields.push(`${sql} AS _id`);
            groups.push(sql);
            continue;
          }
          const sql = expr(v, null);
          fields.push(`${sql} AS _id`);
          groups.push(sql);
        } else {
          fields.push(`${expr(v, ctx)} AS "${snake(k)}"`);
        }
      }
      select = fields.join(', ');
      if (groups.length) groupBy = groups.join(', ');
      continue;
    }

    if (op === '$sort') {
      const parts = Object.entries(arg).map(([k, dir]) => `"${snakePath(k)}" ${Number(dir) < 0 ? 'DESC' : 'ASC'}`);
      // 在 $group 之前的 $sort 只影响 $first/$last 的取值顺序，
      // 不能作为最终 ORDER BY（否则列不在 GROUP BY 中会报语法错误）。
      if (!groupBy && !select) {
        preSortExpr = parts.join(', ');
        continue;
      }
      order = ` ORDER BY ${parts.join(', ')}`;
      continue;
    }

    if (op === '$limit') { limit = ` LIMIT ${Number(arg)}`; continue; }
    if (op === '$skip') { limit = ` OFFSET ${Number(arg)}${limit}`; continue; }

    if (op === '$count') {
      select = 'count(*)::int AS "' + snake(String(arg)) + '"';
      continue;
    }

    throw new Error(`聚合 stage 暂未支持: ${op}`);
  }

  const cols = select || '*';
  // $unwind：把 JSONB 数组展开成多行。用 LATERAL jsonb_array_elements 实现，
  // preserveNullAndEmptyArrays=true 时保留空数组行。
  let from = `"${table}"`;
  if (unwindJson) {
    const { path, preserve } = unwindJson;
    const lateral = preserve
      ? `LEFT JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof("${path}")='array' THEN "${path}" ELSE '[]'::jsonb END) AS _unw(elem) ON TRUE`
      : `CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof("${path}")='array' THEN "${path}" ELSE '[]'::jsonb END) AS _unw(elem)`;
    from = `"${table}" ${lateral}`;
  }

  let sql = `SELECT ${cols} FROM ${from} WHERE ${where}`;
  if (groupBy) sql += ` GROUP BY ${groupBy}`;
  if (having) sql += ` HAVING ${having}`;
  sql += order + limit;
  return { sql, values };
}

