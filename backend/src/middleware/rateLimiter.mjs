// src/middleware/rateLimiter.mjs
import rateLimit from 'express-rate-limit';

function withLimiterDefaults(config) {
  return {
    standardHeaders: true,
    legacyHeaders: false,
    // 反向代理下优先读取 x-forwarded-for 的首个 IP
    keyGenerator: (req) => {
      const fwd = req.headers['x-forwarded-for'];
      if (typeof fwd === 'string' && fwd.length > 0) {
        return fwd.split(',')[0].trim();
      }
      return req.ip;
    },
    ...config,
  };
}

export function isCtripCompetitorAddRequest(req) {
  return req.method === 'POST'
    && /^\/hotels\/monitor\/[^/]+\/competitors\/from-ctrip\/?$/.test(req.path);
}

export const apiLimiter = rateLimit(withLimiterDefaults({
  windowMs: 15 * 60 * 1000, // 15分钟
  max: 200,
  message: { error: '请求过于频繁，请稍后再试' },
  // 健康检查与携程竞对添加使用各自限流：不能被普通页面轮询的 IP 总额度误伤。
  skip: (req) => req.path === '/health'
    || req.originalUrl === '/api/health'
    || isCtripCompetitorAddRequest(req),
}));

// 携程竞对添加必须保留限流，但独立于全站 API 的 IP 桶；一次页面轮询洪峰不应阻断用户提交。
export const ctripCompetitorAddLimiter = rateLimit(withLimiterDefaults({
  windowMs: 15 * 60 * 1000,
  max: 12,
  message: { error: '携程竞对添加操作过于频繁，请稍后再试' },
}));

export const authLimiter = process.env.NODE_ENV === 'test'
  ? (req, res, next) => next() // 测试环境放通,避免单测并发报 429
  : rateLimit(withLimiterDefaults({
      windowMs: 15 * 60 * 1000, // 15分钟
      max: 30, // 防暴力破解与频繁撞库
      message: { error: '登录与认证请求过于频繁，请稍后再试' },
    }));
