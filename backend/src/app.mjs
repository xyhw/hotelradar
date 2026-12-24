// src/app.mjs - HotelRadar 后端主入口
import 'dotenv/config';
// 临时目录防护：必须早于任何浏览器/子进程相关模块（PLAYWRIGHT 依赖 TMPDIR 建 artifacts）
import './util/tmpdirGuard.mjs';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { connectDB } from './config/db.mjs';
import { getBuildInfo, logBuildInfo } from './util/buildInfo.mjs';
import { connectRedis } from './config/redis.mjs';
import authRoutes from './routes/auth.mjs';
import hotelRoutes from './routes/hotels.mjs';
import monitorRoutes from './routes/monitor.mjs';
import reportRoutes from './routes/reports.mjs';
import alertRoutes from './routes/alerts.mjs';
import creditRoutes from './routes/credits.mjs';
import legacyOrderRoutes from './routes/orders.mjs';
import aiAdviceRoutes from './routes/aiAdvice.mjs';
import uiRoutes from './routes/ui.mjs';
import wechatRoutes from './routes/wechat.mjs';
import aibotRoutes from './routes/aibot.mjs';
import userCtripRoutes from './routes/ctrip.mjs';
import desktopCtripRoutes from './routes/desktopCtrip.mjs';
import { errorHandler } from './middleware/errorHandler.mjs';
import { apiLimiter } from './middleware/rateLimiter.mjs';
import { installProcessErrorHooks } from './utils/errorBuffer.mjs';
import adminRoutes from './routes/admin.mjs';
import { startScheduler } from './services/scheduler.mjs';
import { startScrapeQueueConsumer } from './services/scrapeQueue.mjs';

const app = express();
const PORT = process.env.PORT || 3000;
const ENABLE_SCHEDULER = String(process.env.ENABLE_SCHEDULER || '').toLowerCase() === 'true';

// 进程级错误捕获（未处理 Promise/异常进错误缓冲，供 /api/admin/error-report 分析）
installProcessErrorHooks();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const WEB_DIST_DIR = process.env.WEB_DIST_DIR || path.resolve(__dirname, '../public');
const hasWebDist = fs.existsSync(path.join(WEB_DIST_DIR, 'index.html'));

// 反向代理场景下启用真实 IP（如 Nginx / Docker ingress）
app.set('trust proxy', 1);
// 动态 API 不应走浏览器协商缓存，否则 axios 会把 304 当失败处理。
app.set('etag', false);

// CORS 白名单（逗号分隔）
const rawOrigins = process.env.CORS_ORIGIN || '*';
const allowedOrigins = rawOrigins === '*'
  ? '*'
  : rawOrigins.split(',').map(s => s.trim()).filter(Boolean);
const corsOptions = allowedOrigins === '*'
  ? { origin: '*' } // 通配符模式下不启用 credentials，避免浏览器拦截
  : { origin: allowedOrigins, credentials: true };

// 安全头。
// 注意：helmet 默认发 Strict-Transport-Security 且在 CSP 里加 upgrade-insecure-requests，
// 这两项只适用于 HTTPS 环境。当前部署是「固定 IP + 明文 HTTP」，
// 浏览器收到后会强制把 http 资源升级成 https → ERR_SSL_PROTOCOL_ERROR → 白屏。
// 因此按实际协议决定是否启用这两项（HTTPS 域名上线后可通过 ENABLE_HTTPS_HEADERS=true 打开）。
const useHttpsHeaders = String(process.env.ENABLE_HTTPS_HEADERS || '').toLowerCase() === 'true';
app.use(helmet({
  hsts: useHttpsHeaders,
  contentSecurityPolicy: {
    useDefaults: true,
    directives: {
      ...(useHttpsHeaders ? { upgradeInsecureRequests: [] } : { upgradeInsecureRequests: null }),
      // Vant 图标字体托管在 at.alicdn.com，CSP 需显式放行 http/https 字体源
      fontSrc: ["'self'", 'https:', 'http:', 'data:'],
    },
  },
}));
app.use(cors(corsOptions));
app.use(morgan(process.env.NODE_ENV === 'production' ? 'combined' : 'dev'));
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true, limit: '1mb' }));
app.use('/api', (_req, res, next) => {
  res.set({
    'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
    'Pragma': 'no-cache',
    'Expires': '0',
    'Surrogate-Control': 'no-store',
  });
  next();
});
app.use('/api', apiLimiter);

// 路由
app.use('/api/auth', authRoutes);
app.use('/api/hotels', hotelRoutes);
app.use('/api/monitor', monitorRoutes);
app.use('/api/reports', reportRoutes);
app.use('/api/alerts', alertRoutes);
app.use('/api/credits', creditRoutes);
// Legacy cash-order compatibility routes. New package purchases should use /api/credits.
app.use('/api/orders', legacyOrderRoutes);
app.use('/api/ai-advice', aiAdviceRoutes);
app.use('/api/ui', uiRoutes);
app.use('/api/wechat', wechatRoutes);
app.use('/api/aibot', aibotRoutes);
// T7：用户端「我的-携程账号绑定」（会话状态/自助绑定/失效检测；鉴权在路由内）
app.use('/api/ctrip', userCtripRoutes);
app.use('/api/desktop/ctrip', desktopCtripRoutes);
app.use('/api/admin', adminRoutes);

// 只读错误分析接口（供 Codex / 运维通过日志排查运行错误）：
// 需在环境变量配置 ERROR_REPORT_TOKEN，并带 ?token= 或 Authorization: Bearer 访问；
// 未配置 token 时该接口一律 404（默认关闭，避免暴露内部错误信息）。
app.get('/api/error-report', async (req, res) => {
  const expected = String(process.env.ERROR_REPORT_TOKEN || '').trim();
  if (!expected) return res.status(404).json({ error: 'Not Found' });
  const auth = String(req.headers.authorization || '');
  const provided = String(req.query.token || '') || (auth.startsWith('Bearer ') ? auth.slice(7) : '');
  if (provided !== expected) return res.status(401).json({ error: 'unauthorized' });
  try {
    const { analyzeErrors, getErrorBufferSize } = await import('./utils/errorBuffer.mjs');
    const report = analyzeErrors({
      since: req.query.since ? String(req.query.since) : null,
      source: req.query.source ? String(req.query.source) : null,
      limit: Math.min(500, Math.max(1, Number(req.query.limit) || 200)),
    });
    res.json({ ok: true, bufferSize: getErrorBufferSize(), generatedAt: new Date().toISOString(), ...report });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// 健康检查:版本号读取失败不阻断启动(仅用于展示)
const APP_VERSION = (() => {
  try {
    const { version } = JSON.parse(
      fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
    );
    return version;
  } catch {
    return 'unknown';
  }
})();
const healthHandler = (_req, res) => {
  // 护栏②：暴露代码版本与「进程是否落后于磁盘代码」，curl /health 即可自查是否跑旧代码
  // 出站可靠性：暴露重试积压/死信，告警静默丢失时可查
  Promise.all([
    getBuildInfo().catch(() => null),
    import('./services/outboundRetry.mjs')
      .then((m) => m.getOutboundStats())
      .catch(() => null),
  ]).then(([build, outbound]) => {
    res.json({
      status: 'ok',
      timestamp: new Date().toISOString(),
      version: APP_VERSION,
      build: build || undefined,
      outbound: outbound || undefined,
      env: process.env.NODE_ENV || 'development',
    });
  });
};

app.get('/health', healthHandler);
app.get('/api/health', healthHandler);

// 前端静态资源（可选，生产一体化部署时启用）
if (hasWebDist) {
  app.use(express.static(WEB_DIST_DIR));
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api/') || req.path === '/health' || req.path === '/api/health') {
      return next();
    }
    return res.sendFile(path.join(WEB_DIST_DIR, 'index.html'));
  });
}

// 404
app.use((_req, res) => {
  res.status(404).json({ error: 'Not Found' });
});

// 错误处理
app.use(errorHandler);

// 启动
async function start() {
  try {
    // 数据库驱动切换：DB_DRIVER=postgres + PG_URL 时使用 PostgreSQL，否则 MongoDB
    const { DB_DRIVER, connectDatabase, ensureSchema } = await import('./db/index.mjs');
    console.log(`[db] 驱动: ${DB_DRIVER}`);
    await connectDatabase();
    if (DB_DRIVER === 'postgres') {
      // 首次启动自动建表；已存在则跳过（CREATE TABLE IF NOT EXISTS）
      await ensureSchema();
      // PG 唯一索引同步：补齐 schema.sql 可能漏建的模型级唯一索引（与 Mongo syncIndexes 对应）
      try {
        const { syncPgIndexes } = await import('./db/postgres/syncIndexes.mjs');
        await syncPgIndexes();
      } catch (e) {
        console.error('⚠️ PG 索引同步失败，继续启动:', e.message);
      }
    }

    // MongoDB 专属：同步 schema 索引（PG 的索引在 schema.sql 里）
    if (DB_DRIVER === 'mongo') {
      try {
        const { syncMongoIndexes } = await import('./config/syncIndexes.mjs');
        await syncMongoIndexes();
      } catch (e) {
        console.error('⚠️ 索引同步失败，继续启动:', e.message);
      }
    }

    // 回收上次进程异常退出遗留的僵尸采集任务（queued/running），最终一致性清理
    try {
      const { reapOrphanedScrapeJobs } = await import('./services/scrapeService.mjs');
      await reapOrphanedScrapeJobs();
    } catch (e) {
      console.error('⚠️ 回收僵尸采集任务失败，继续启动:', e.message);
    }

    // Redis 允许降级：连接失败时仍可提供核心 API（缓存/队列功能受限）
    try {
      await connectRedis();
    } catch (redisErr) {
      console.error('⚠️ Redis 连接失败，服务以降级模式启动:', redisErr.message);
    }

    app.listen(PORT, () => {
      console.log(`🚀 HotelRadar API 运行在 http://localhost:${PORT}`);
      // 护栏②：启动即打印代码版本，磁盘代码比进程新时直接告警（今天曾跑 5 天旧代码无任何信号）
      logBuildInfo('backend').catch(() => {});
      // 队列消费者始终启动，保证 manual/monitor_add 入队任务即使 scheduler 关闭也能执行
      startScrapeQueueConsumer();
      // 出站可靠性：告警/日报发送失败按退避自动重试，彻底失败进死信（不再静默丢弃）
      import('./services/outboundRetry.mjs')
        .then((m) => m.startOutboundRetryWorker())
        .catch((e) => console.error('⚠️ 出站重试 worker 启动失败:', e.message));
      if (ENABLE_SCHEDULER) {
        console.log('🕒 Scheduler: enabled');
        startScheduler();
      } else {
        console.log('🕒 Scheduler: disabled');
      }

      // 飞书自建应用长连接：从数据库同步 active 应用并拉起 WSClient
      // 失败不阻断服务启动（凭证未配置/网络异常时仅告警）
      import('./feishu/wsManager.mjs')
        .then((m) => m.syncFeishuConnectionsFromDb())
        .then((r) => {
          if (r && r.length) console.log(`🪽 飞书长连接已拉起 ${r.filter((x) => x.ok).length}/${r.length} 个应用`);
        })
        .catch((e) => console.error('⚠️ 飞书长连接同步失败，继续启动:', e.message));
    });

    // 优雅退出：断开全部飞书长连接，避免事件重复投递
    const shutdown = async () => {
      try {
        const m = await import('./feishu/wsManager.mjs');
        await m.stopAllFeishuConnections();
      } catch { /* 模块加载失败时静默 */ }
      process.exit(0);
    };
    process.on('SIGTERM', shutdown);
    process.on('SIGINT', shutdown);
  } catch (err) {
    console.error('启动失败:', err);
    process.exit(1);
  }
}

start();

export default app;
