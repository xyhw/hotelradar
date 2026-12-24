// backend/src/utils/errorBuffer.mjs
//
// 进程内错误环形缓冲 + 归类分析。目的：让运维/Codex 能通过一个只读接口
// 拿到“运行中各类错误”的聚类摘要，无需登录服务器翻 docker logs。
//
// 记录来源：
//   - errorHandler 中间件（HTTP 500 等）
//   - unhandledRejection / uncaughtException
//   - 主动 recordError() 调用（如关键后台任务失败）
//
// 刻意只用内存（最多 MAX 条），不落盘、不依赖外部服务；重启即清空（长期历史仍看 docker logs）。
const MAX = Number(process.env.ERROR_BUFFER_MAX || 500);
const buf = []; // { at, source, message, stack?, meta? }

function normalize(msg) {
  return String(msg || '')
    .replace(/\b[0-9a-f]{8,}\b/gi, '<id>')
    .replace(/\b\d{2,}\b/g, '<num>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300);
}

function coarseType(s) {
  const t = String(s || '').toLowerCase();
  if (/etimedout|timeout|超时/.test(t)) return 'timeout';
  if (/econn|refused|enotfound|econnreset|network|网络/.test(t)) return 'network';
  if (/登录|login|401|token|鉴权|unauthor/.test(t)) return 'auth';
  if (/pg|postgres|sql|数据库|relation|column|null value/.test(t)) return 'database';
  if (/ctrip|携程/.test(t)) return 'ctrip';
  if (/fetch failed|request failed|failed to fetch/.test(t)) return 'http-fetch';
  return 'other';
}

export function recordError(source, error, meta = null) {
  const message = typeof error === 'string' ? error : (error && error.message) || String(error);
  const stack = error && error.stack ? String(error.stack).slice(0, 2000) : (meta && meta.stack ? String(meta.stack).slice(0, 2000) : undefined);
  const entry = {
    at: new Date().toISOString(),
    source: String(source || 'unknown'),
    message: String(message).slice(0, 1000),
    type: coarseType(message),
    stack,
    meta: meta || undefined,
  };
  buf.push(entry);
  if (buf.length > MAX) buf.splice(0, buf.length - MAX);
  return entry;
}

// 安装进程级兜底捕获（幂等）
let installed = false;
export function installProcessErrorHooks() {
  if (installed) return;
  installed = true;
  process.on('unhandledRejection', (reason) => {
    recordError('unhandledRejection', reason);
  });
  process.on('uncaughtException', (err) => {
    recordError('uncaughtException', err);
    // 不在此处退出进程，保持与既有“降级运行”策略一致；由上层日志观察。
  });
}

// 生成归类摘要
export function analyzeErrors({ since = null, source = null, limit = 200 } = {}) {
  const sinceMs = since ? Date.parse(since) : null;
  const filtered = buf.filter((e) => {
    if (source && e.source !== source) return false;
    if (sinceMs && Date.parse(e.at) < sinceMs) return false;
    return true;
  });
  const byType = {};
  const buckets = new Map();
  for (const e of filtered) {
    byType[e.type] = (byType[e.type] || 0) + 1;
    const key = e.type + '|' + normalize(e.message);
    const cur = buckets.get(key) || { type: e.type, sample: e.message.slice(0, 240), count: 0, lastAt: e.at };
    cur.count++;
    cur.lastAt = e.at;
    buckets.set(key, cur);
  }
  const top = [...buckets.values()].sort((a, b) => b.count - a.count).slice(0, limit);
  return {
    total: filtered.length,
    byType: Object.fromEntries(Object.entries(byType).sort((a, b) => b[1] - a[1])),
    top,
    recent: filtered.slice(-20).reverse(), // 最近 20 条
    bufferMax: MAX,
  };
}

export function getErrorBufferSize() {
  return buf.length;
}
