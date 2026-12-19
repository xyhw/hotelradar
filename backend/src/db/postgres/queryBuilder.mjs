// Mongoose 查询语法 → SQL 翻译层
// 支持：等值、$in、$nin、$gte/$gt/$lte/$lt、$ne、$exists、$regex、$or、$and
// 复杂聚合不在此处理（需单独手写 SQL）

// Mongoose 字段名 → PG 列名
export function toSnake(name) {
  return name.replace(/[A-Z]/g, (c) => '_' + c.toLowerCase());
}

const SAFE_COLUMN = /^[a-z_][a-z0-9_]*$/;

function col(field) {
  // 嵌套路径（pointAdvice.summary / localClient.idempotencyKey）→ JSONB 取路径
  // 注意：JSONB 内部按原对象序列化，键名保持驼峰（不做 snake 转换）
  if (field.includes('.')) {
    const parts = field.split('.');
    if (!parts.every((p) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(p))) throw new Error(`非法嵌套字段: ${field}`);
    const head = toSnake(parts[0]);      // 顶层列名仍是蛇形
    const rest = parts.slice(1);         // JSONB 内部键保持驼峰
    return `"${head}"#>>'{${rest.join(',')}}'`;
  }
  const snake = toSnake(field);
  if (!SAFE_COLUMN.test(snake)) throw new Error(`非法字段名: ${field}`);
  return `"${snake}"`;
}

// 嵌套路径在 WHERE 里返回 TEXT，比较数值时需显式转换
function needsNumeric(row) {
  return row.op === '$gte' || row.op === '$gt' || row.op === '$lte' || row.op === '$lt';
}

/**
 * 把 Mongoose 过滤条件翻译为 WHERE 子句。
 * @returns {{ sql: string, values: any[] }}
 */
export function buildWhere(filter = {}, startIndex = 1) {
  const values = [];
  let idx = startIndex;

  const walk = (cond) => {
    const parts = [];
    for (const [key, raw] of Object.entries(cond || {})) {
      if (raw === undefined) continue;

      if (key === '$or') {
        const subs = (raw || []).map((c) => walk(c)).filter((s) => s && s !== 'TRUE');
        if (subs.length) parts.push(`(${subs.join(' OR ')})`);
        continue;
      }
      if (key === '$and') {
        const subs = (raw || []).map((c) => walk(c)).filter((s) => s && s !== 'TRUE');
        if (subs.length) parts.push(`(${subs.join(' AND ')})`);
        continue;
      }
      if (key.startsWith('$')) continue; // 不支持的顶层操作符跳过

      // _id 直接对应主键；嵌套路径走 JSONB #>>
      const nested = key.includes('.');
      const column = key === '_id' ? '"_id"' : col(key);

      if (raw !== null && typeof raw === 'object' && !Array.isArray(raw) && !(raw instanceof Date)) {
        for (const [op, val] of Object.entries(raw)) {
          switch (op) {
            case '$in':
              if (!Array.isArray(val) || !val.length) { parts.push('FALSE'); break; }
              values.push(val.map(String));
              parts.push(nested
                ? `${column} = ANY($${idx}::text[])`
                : `${column} = ANY($${idx})`);
              idx += 1;
              break;
            case '$nin':
              // Mongo 语义：字段值不在列表内（含字段缺失也算“不在”）
              if (!Array.isArray(val) || !val.length) break;
              values.push(nested ? val.map(String) : val);
              parts.push(`(${column} IS NULL OR NOT (${column} = ANY($${idx}::text[])))`);
              idx += 1;
              break;
            case '$ne':
              values.push(val); parts.push(`(${column} IS DISTINCT FROM $${idx})`); idx += 1; break;
            case '$gte':
            case '$gt':
            case '$lte':
            case '$lt': {
              const symbol = { $gte: '>=', $gt: '>', $lte: '<=', $lt: '<' }[op];
              values.push(val);
              parts.push(nested
                ? `(${column})::numeric ${symbol} $${idx}`
                : `${column} ${symbol} $${idx}`);
              idx += 1;
              break;
            }
            case '$exists':
              if (nested) {
                // JSONB 路径不存在时 #>> 返回 NULL
                parts.push(val
                  ? `(${column} IS NOT NULL)`
                  : `(${column} IS NULL)`);
              } else {
                parts.push(val ? `${column} IS NOT NULL` : `${column} IS NULL`);
              }
              break;
            case '$regex':
              values.push(String(val)); parts.push(`${column} ~* $${idx}`); idx += 1; break;
            default: break;
          }
        }
        continue;
      }

      if (raw === null) { parts.push(`${column} IS NULL`); continue; }
      if (Array.isArray(raw)) {
        values.push(raw); parts.push(`${column} = ANY($${idx}::text[])`); idx += 1; continue;
      }
      values.push(raw); parts.push(`${column} = $${idx}`); idx += 1;
    }
    return parts.length ? parts.join(' AND ') : 'TRUE';
  };

  return { sql: walk(filter), values };
}

const SAFE_ORDER = /^-?[a-zA-Z_][a-zA-Z0-9_]*$/;

/** 排序：支持对象 {field:1|-1} 或字符串 'field' / '-field' */
export function buildOrderBy(orderBy) {
  if (!orderBy) return '';
  const parts = [];
  if (typeof orderBy === 'string') {
    for (const raw of orderBy.split(/\s+/).filter(Boolean)) {
      const dir = raw.startsWith('-') ? 'DESC' : 'ASC';
      const f = raw.replace(/^-/, '');
      if (SAFE_ORDER.test(f)) parts.push(`${col(f)} ${dir}`);
    }
  } else if (typeof orderBy === 'object') {
    for (const [f, dir] of Object.entries(orderBy)) {
      if (SAFE_ORDER.test(f)) parts.push(`${col(f)} ${Number(dir) < 0 ? 'DESC' : 'ASC'}`);
    }
  }
  return parts.length ? ` ORDER BY ${parts.join(', ')}` : '';
}

/** 选择列：仅支持排除模式（'-passwordHash'）或全选 */
export function buildProjection(select) {
  if (!select) return '*';
  const text = typeof select === 'string' ? select : Object.entries(select).filter(([, v]) => v).map(([k]) => k).join(' ');
  const excludes = text.split(/\s+/).filter((s) => s.startsWith('-')).map((s) => toSnake(s.slice(1)));
  if (!excludes.length) return '*';
  // 用 row_to_json 后删字段较复杂，这里返回 *，由上层按需剔除
  return '*';
}

/** 返回列中需剔除的字段（供上层过滤敏感字段） */
export function excludedFields(select) {
  if (!select || typeof select !== 'string') return [];
  return select.split(/\s+/).filter((s) => s.startsWith('-')).map((s) => s.slice(1));
}
