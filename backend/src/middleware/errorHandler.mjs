// src/middleware/errorHandler.mjs
import { recordError } from '../utils/errorBuffer.mjs';

export function errorHandler(err, req, res, next) {
  console.error('[ERROR]', err.message, err.stack);
  const status = err.status || 500;
  // 只把“服务端错误(5xx)”记进错误缓冲（4xx 多为客户端/业务校验，不入错误分析）
  if (status >= 500) {
    recordError('http', err, {
      method: req?.method,
      path: req?.originalUrl || req?.url,
      status,
    });
  }
  res.status(status).json({
    error: err.message || '服务器内部错误',
    ...(process.env.NODE_ENV === 'development' ? { stack: err.stack } : {})
  });
}
