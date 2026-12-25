import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';

// 本文件不起数据库：禁用 mongoose 缓冲超时，避免首个查询白等 10000ms 默认超时
// （scraper 的 getChannelConfig 在无连接时会走 catch 回退到 DEFAULT_CHANNEL_CONFIG）。
mongoose.set('bufferTimeoutMS', 0);

import {
  classifyScrapeRetryError,
  isScrapeRetryChainEligible,
  HotelScraper,
} from '../src/lib/scraper.mjs';

describe('scrape retry policy', () => {
  it('allows only DNS lookup and connection refusal codes from safe code fields', () => {
    for (const code of ['ENOTFOUND', 'ECONNREFUSED']) {
      assert.deepEqual(classifyScrapeRetryError({ code }), {
        code,
        retryableBeforeSend: true,
      });
      assert.equal(classifyScrapeRetryError({ cause: { code } }).retryableBeforeSend, true);
    }
  });

  it('rejects transport errors without approved pre-send evidence and application errors', () => {
    for (const error of [
      { code: 'ETIMEDOUT' }, { code: 'ECONNRESET' }, { code: 'HTTP_503' },
      { response: { status: 429 } }, { code: 'API_BLOCKED' },
      { code: 'EMPTY_ROOM_LIST' }, { code: 'CHANNEL_COOLDOWN' },
      { code: 'CHANNEL_DISABLED' }, { message: 'getaddrinfo ENOTFOUND host' },
      { code: 'NETWORK' }, { code: 'NETWORK', cause: { code: 'ECONNREFUSED' } },
      { code: 'H5ApiError', message: 'request failed' },
    ]) {
      assert.equal(classifyScrapeRetryError(error).retryableBeforeSend, false);
    }
  });

  it('retries a non-empty chain only when every attempted channel has whitelist evidence', () => {
    const eligible = (code, channelUsed = 'jj_h5') => ({
      channelUsed,
      channelAttempted: true,
      failureCode: code,
      retryableBeforeSend: true,
      cooldownHit: false,
    });
    assert.equal(isScrapeRetryChainEligible([eligible('ENOTFOUND'), eligible('ECONNREFUSED', 'jj_pc')]), true);
    assert.equal(isScrapeRetryChainEligible([]), false);
    assert.equal(isScrapeRetryChainEligible([eligible('ENOTFOUND'), { ...eligible('ECONNREFUSED'), retryableBeforeSend: false }]), false);
    assert.equal(isScrapeRetryChainEligible([{ ...eligible('ENOTFOUND'), cooldownHit: true }]), false);
    assert.equal(isScrapeRetryChainEligible([{ ...eligible('ENOTFOUND'), channelAttempted: false }]), false);
    assert.equal(isScrapeRetryChainEligible([{ ...eligible('ECONNRESET'), failureCode: 'ECONNRESET' }]), false);
  });
});

describe('_tryChannel structured failure fields', () => {
  const freshScraper = (mode) => {
    const scraper = new HotelScraper();
    scraper.setMode(mode);
    scraper._sleepBeforeChannel = async () => {};
    scraper._markChannelFailure = async () => ({});
    return scraper;
  };

  it('attaches whitelist classification metadata on task failure', async () => {
    const scraper = freshScraper('api');
    await assert.rejects(
      scraper._tryChannel('jj_h5', async () => {
        throw Object.assign(new Error('getaddrinfo ENOTFOUND x'), { code: 'ENOTFOUND' });
      }),
      (err) => {
        assert.equal(err.channelUsed, 'jj_h5');
        assert.equal(err.failureCode, 'ENOTFOUND');
        assert.equal(err.retryableBeforeSend, true);
        assert.equal(err.channelAttempted, true);
        assert.equal(err.cooldownHit, false);
        assert.equal(err.code, 'ENOTFOUND');
        return true;
      },
    );
  });

  it('marks rejection-class errors as not retryable before send', async () => {
    const scraper = freshScraper('api');
    await assert.rejects(
      scraper._tryChannel('jj_h5', async () => {
        throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
      }),
      (err) => {
        assert.equal(err.failureCode, 'ECONNRESET');
        assert.equal(err.retryableBeforeSend, false);
        assert.equal(err.channelAttempted, true);
        return true;
      },
    );
  });

  it('classifies plain errors without code as empty classification', async () => {
    const scraper = freshScraper('api');
    await assert.rejects(
      scraper._tryChannel('jj_h5', async () => {
        throw new Error('whatever');
      }),
      (err) => {
        assert.equal(err.failureCode, '');
        assert.equal(err.retryableBeforeSend, false);
        assert.equal(err.channelAttempted, true);
        return true;
      },
    );
  });

  it('marks mode-disabled branch as not retryable', async () => {
    const scraper = freshScraper('browser');
    await assert.rejects(
      scraper._tryChannel('jj_h5', async () => 'unused'),
      (err) => {
        assert.equal(err.code, 'CHANNEL_DISABLED');
        assert.equal(err.channelAttempted, false);
        assert.equal(err.retryableBeforeSend, false);
        assert.equal(err.failureCode, 'CHANNEL_DISABLED');
        return true;
      },
    );
  });

  it('marks cooldown branch as not retryable', async () => {
    const scraper = freshScraper('api');
    scraper._channelStates['jj_h5'].cooldownUntil = Date.now() + 60000;
    await assert.rejects(
      scraper._tryChannel('jj_h5', async () => 'unused'),
      (err) => {
        assert.equal(err.code, 'CHANNEL_COOLDOWN');
        assert.equal(err.cooldownHit, true);
        assert.equal(err.channelAttempted, false);
        assert.equal(err.retryableBeforeSend, false);
        assert.equal(err.failureCode, 'CHANNEL_COOLDOWN');
        return true;
      },
    );
  });
});

describe('fetchHotelData stageFailures collection', () => {
  const freshScraper = () => {
    const scraper = new HotelScraper();
    scraper.setMode('api');
    scraper._sleepBeforeChannel = async () => {};
    scraper._markChannelFailure = async () => ({});
    return scraper;
  };
  const connErr = (c) => Object.assign(new Error(c.toLowerCase() + ' x'), { code: c });

  it('锦江链全白名单收集', async () => {
    const scraper = freshScraper();
    scraper._fetchViaH5 = async () => {
      throw connErr('ENOTFOUND');
    };
    scraper._fetchViaPc = async () => {
      throw connErr('ECONNREFUSED');
    };
    await assert.rejects(
      scraper.fetchHotelData({ providerId: 'jinjiang', hotelId: 'jj_t1', name: 'T' }, '2026-10-08', '2026-10-09'),
      (err) => {
        assert.equal(err.code, 'SCRAPE_CHAIN_FAILED');
        assert.ok(err.message.startsWith('SCRAPE_CHAIN_FAILED | '));
        assert.ok(err.message.includes('API_H5:'));
        assert.deepEqual(err.channelChain, ['H5', 'PC']);
        assert.equal(err.cooldownHit, false);
        assert.deepEqual(err.stageFailures, [
          { channelUsed: 'jj_h5', channelAttempted: true, failureCode: 'ENOTFOUND', retryableBeforeSend: true, cooldownHit: false },
          { channelUsed: 'jj_pc', channelAttempted: true, failureCode: 'ECONNREFUSED', retryableBeforeSend: true, cooldownHit: false },
        ]);
        return true;
      },
    );
  });

  it('锦江混合失败按通道记录', async () => {
    const scraper = freshScraper();
    scraper._fetchViaH5 = async () => {
      throw connErr('ENOTFOUND');
    };
    scraper._fetchViaPc = async () => {
      throw connErr('ECONNRESET');
    };
    await assert.rejects(
      scraper.fetchHotelData({ providerId: 'jinjiang', hotelId: 'jj_t1', name: 'T' }, '2026-10-08', '2026-10-09'),
      (err) => {
        assert.equal(err.stageFailures[0].retryableBeforeSend, true);
        assert.deepEqual(err.stageFailures[1], {
          channelUsed: 'jj_pc', channelAttempted: true, failureCode: 'ECONNRESET', retryableBeforeSend: false, cooldownHit: false,
        });
        return true;
      },
    );
  });

  it('华住链收集', async () => {
    const scraper = freshScraper();
    scraper._fetchViaHuazhu = async () => {
      throw connErr('ECONNREFUSED');
    };
    await assert.rejects(
      scraper.fetchHotelData({ providerId: 'huazhu', hotelId: 'huazhu:t1', name: 'T' }, '2026-10-08', '2026-10-09'),
      (err) => {
        assert.deepEqual(err.stageFailures, [
          { channelUsed: 'hz_v2', channelAttempted: true, failureCode: 'ECONNREFUSED', retryableBeforeSend: true, cooldownHit: false },
          { channelUsed: 'hz_legacy', channelAttempted: true, failureCode: 'ECONNREFUSED', retryableBeforeSend: true, cooldownHit: false },
        ]);
        assert.deepEqual(err.channelChain, ['HUAZHU_V2', 'HUAZHU_LEGACY']);
        return true;
      },
    );
  });

  it('冷却通道记为未尝试且不可重试', async () => {
    const scraper = freshScraper();
    scraper._channelStates['jj_h5'].cooldownUntil = Date.now() + 60000;
    let h5Calls = 0;
    scraper._fetchViaH5 = async () => {
      h5Calls += 1;
      return { rooms: [] };
    };
    scraper._fetchViaPc = async () => {
      throw connErr('ENOTFOUND');
    };
    await assert.rejects(
      scraper.fetchHotelData({ providerId: 'jinjiang', hotelId: 'jj_t1', name: 'T' }, '2026-10-08', '2026-10-09'),
      (err) => {
        assert.equal(err.cooldownHit, true);
        assert.deepEqual(err.stageFailures[0], {
          channelUsed: 'jj_h5', channelAttempted: false, failureCode: 'CHANNEL_COOLDOWN', retryableBeforeSend: false, cooldownHit: true,
        });
        assert.equal(err.stageFailures[1].failureCode, 'ENOTFOUND');
        assert.equal(h5Calls, 0);
        return true;
      },
    );
  });
});

describe('_shouldRetryScrape whitelist decision', () => {
  const mkErr = (props, message = 'x') => Object.assign(new Error(message), props);
  const ok = (c, ch = 'jj_h5') => ({
    channelUsed: ch,
    channelAttempted: true,
    failureCode: c,
    retryableBeforeSend: true,
    cooldownHit: false,
  });

  it('整链全白名单允许重试', () => {
    const scraper = new HotelScraper();
    const e = mkErr({
      code: 'SCRAPE_CHAIN_FAILED',
      stageFailures: [ok('ENOTFOUND'), ok('ECONNREFUSED', 'jj_pc')],
    });
    assert.equal(scraper._shouldRetryScrape(e), true);
  });

  it('整链混入拒绝类错误不重试', () => {
    const scraper = new HotelScraper();
    const e = mkErr({
      code: 'SCRAPE_CHAIN_FAILED',
      stageFailures: [ok('ENOTFOUND'), { ...ok('ECONNRESET'), retryableBeforeSend: false }],
    });
    assert.equal(scraper._shouldRetryScrape(e), false);
  });

  it('整链含冷却不重试', () => {
    const scraper = new HotelScraper();
    const e = mkErr({
      code: 'SCRAPE_CHAIN_FAILED',
      stageFailures: [{ ...ok('ENOTFOUND'), cooldownHit: true }],
    });
    assert.equal(scraper._shouldRetryScrape(e), false);
  });

  it('整链含未尝试通道不重试', () => {
    const scraper = new HotelScraper();
    const e = mkErr({
      code: 'SCRAPE_CHAIN_FAILED',
      stageFailures: [ok('ENOTFOUND'), { ...ok('ENOTFOUND', 'jj_pc'), channelAttempted: false }],
    });
    assert.equal(scraper._shouldRetryScrape(e), false);
  });

  it('空 stageFailures 与无字段的链错误不重试', () => {
    const scraper = new HotelScraper();
    assert.equal(scraper._shouldRetryScrape(mkErr({ code: 'SCRAPE_CHAIN_FAILED', stageFailures: [] })), false);
    assert.equal(scraper._shouldRetryScrape(mkErr({ code: 'SCRAPE_CHAIN_FAILED' })), false);
  });

  it('单错仅白名单允许', () => {
    const scraper = new HotelScraper();
    assert.equal(scraper._shouldRetryScrape(mkErr({ code: 'ENOTFOUND' })), true);
    assert.equal(scraper._shouldRetryScrape(mkErr({ code: 'ECONNREFUSED' })), true);
    assert.equal(scraper._shouldRetryScrape(mkErr({ cause: { code: 'ECONNREFUSED' } }, 'fetch failed')), true);
  });

  it('单错拒绝清单', () => {
    const scraper = new HotelScraper();
    assert.equal(scraper._shouldRetryScrape(mkErr({ code: 'ETIMEDOUT' })), false);
    assert.equal(scraper._shouldRetryScrape(mkErr({ code: 'ECONNRESET' })), false);
    assert.equal(scraper._shouldRetryScrape(mkErr({ code: 'EMPTY_ROOM_LIST' })), false);
    assert.equal(scraper._shouldRetryScrape(mkErr({ code: 'SCRAPE_FAILED' })), false);
    assert.equal(scraper._shouldRetryScrape(mkErr({ code: 'RATE_LIMIT' })), false);
    assert.equal(scraper._shouldRetryScrape(mkErr({ code: 'TIMEOUT' }, 'gateway timeout')), false);
    assert.equal(scraper._shouldRetryScrape(new Error('x')), false);
  });

  it('真实 fetchHotelData 链路端到端', async () => {
    const connErr = (c) => Object.assign(new Error(c.toLowerCase() + ' x'), { code: c });
    const freshScraper = () => {
      const scraper = new HotelScraper();
      scraper.setMode('api');
      scraper._sleepBeforeChannel = async () => {};
      scraper._markChannelFailure = async () => ({});
      return scraper;
    };

    const retryableScraper = freshScraper();
    retryableScraper._fetchViaH5 = async () => {
      throw Object.assign(new Error('getaddrinfo ENOTFOUND x'), { code: 'ENOTFOUND' });
    };
    retryableScraper._fetchViaPc = async () => {
      throw Object.assign(new Error('getaddrinfo ENOTFOUND x'), { code: 'ENOTFOUND' });
    };
    await assert.rejects(
      retryableScraper.fetchHotelData({ providerId: 'jinjiang', hotelId: 'jj_t1', name: 'T' }, '2026-10-08', '2026-10-09'),
      (err) => {
        assert.equal(err.code, 'SCRAPE_CHAIN_FAILED');
        assert.equal(retryableScraper._shouldRetryScrape(err), true);
        return true;
      },
    );

    const mixedScraper = freshScraper();
    mixedScraper._fetchViaH5 = async () => {
      throw Object.assign(new Error('getaddrinfo ENOTFOUND x'), { code: 'ENOTFOUND' });
    };
    mixedScraper._fetchViaPc = async () => {
      throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    };
    await assert.rejects(
      mixedScraper.fetchHotelData({ providerId: 'jinjiang', hotelId: 'jj_t1', name: 'T' }, '2026-10-08', '2026-10-09'),
      (err) => {
        assert.equal(err.code, 'SCRAPE_CHAIN_FAILED');
        assert.equal(mixedScraper._shouldRetryScrape(err), false);
        return true;
      },
    );
  });
});

describe('fetchWithRetry retry budget and backoff invariants', () => {
  const hotel = { providerId: 'jinjiang', hotelId: 'jj_t1', name: 'T' };
  const checkIn = '2026-10-08';
  const checkOut = '2026-10-09';
  // 记录退避延迟并立即触发回调：不真实等待，也不依赖 mock.timers 的 tick 时序。
  const withFastTimers = async (fn) => {
    const originalSetTimeout = globalThis.setTimeout;
    const delays = [];
    globalThis.setTimeout = (callback, ms, ...args) => {
      // 只加速 retryWithBackoff 的退避定时器，避免干扰 pg/mongoose 等其它定时器
      const stack = new Error().stack || '';
      if (stack.includes('retryWithBackoff')) {
        delays.push(Number(ms));
        return originalSetTimeout(callback, 0, ...args);
      }
      return originalSetTimeout(callback, ms, ...args);
    };
    try {
      return await fn(delays);
    } finally {
      globalThis.setTimeout = originalSetTimeout;
    }
  };
  const freshScraper = () => {
    const scraper = new HotelScraper();
    scraper.setMode('api');
    scraper._sleepBeforeChannel = async () => {};
    scraper._markChannelFailure = async () => ({});
    return scraper;
  };
  const chainErr = (code, extra = {}) =>
    Object.assign(new Error(`SCRAPE_CHAIN_FAILED | stub:${code}`), {
      code: 'SCRAPE_CHAIN_FAILED',
      stageFailures: [
        {
          channelUsed: 'jj_h5',
          channelAttempted: true,
          failureCode: code,
          retryableBeforeSend: code === 'ENOTFOUND' || code === 'ECONNREFUSED',
          cooldownHit: false,
        },
      ],
      channelUsed: 'jj_h5',
      channelChain: ['H5', 'PC'],
      cooldownHit: false,
      ...extra,
    });

  it('白名单链错误按默认预算重试，退避间隔仍为 2000/4000ms', async () => {
    await withFastTimers(async (delays) => {
      const scraper = freshScraper();
      let attempts = 0;
      scraper.fetchHotelData = async () => {
        attempts += 1;
        throw chainErr('ENOTFOUND');
      };
      const res = await scraper.fetchWithRetry(hotel, checkIn, checkOut);
      assert.equal(attempts, 3, '默认 maxRetries=2 → 共 3 次尝试，预算未被放大');
      assert.deepEqual(delays, [2000, 4000], '退避间隔应为 2000/4000ms');
      assert.equal(res.ok, false);
      assert.equal(res.threw, undefined);
    });
  });

  it('真实通道链重试时每轮仍按原通道顺序（H5 → PC）', async () => {
    await withFastTimers(async (delays) => {
      const scraper = freshScraper();
      const order = [];
      scraper._fetchViaH5 = async () => {
        order.push('jj_h5');
        throw Object.assign(new Error('getaddrinfo ENOTFOUND x'), { code: 'ENOTFOUND' });
      };
      scraper._fetchViaPc = async () => {
        order.push('jj_pc');
        throw Object.assign(new Error('getaddrinfo ENOTFOUND x'), { code: 'ENOTFOUND' });
      };
      const res = await scraper.fetchWithRetry(hotel, checkIn, checkOut);
      assert.deepEqual(
        order,
        ['jj_h5', 'jj_pc', 'jj_h5', 'jj_pc', 'jj_h5', 'jj_pc'],
        '预算内每轮都重跑完整通道链，顺序不变',
      );
      assert.deepEqual(delays, [2000, 4000]);
      assert.equal(res.ok, false);
    });
  });

  it('退避上限仍为 12000ms（第 4 次重试等待被夹到上限而非 16000ms）', async () => {
    await withFastTimers(async (delays) => {
      const scraper = freshScraper();
      let attempts = 0;
      scraper.fetchHotelData = async () => {
        attempts += 1;
        throw chainErr('ECONNREFUSED');
      };
      const res = await scraper.fetchWithRetry(hotel, checkIn, checkOut, 4);
      assert.equal(attempts, 5, 'maxRetries=4 → 共 5 次尝试（测试内传参，不改生产默认）');
      assert.deepEqual(delays, [2000, 4000, 8000, 12000], '第 4 次重试等待应被夹在 12000ms 上限');
      assert.equal(res.ok, false);
    });
  });

  it('预算为 0 时白名单错误也不重试', async () => {
    await withFastTimers(async (delays) => {
      const scraper = freshScraper();
      let attempts = 0;
      scraper.fetchHotelData = async () => {
        attempts += 1;
        throw chainErr('ENOTFOUND');
      };
      const res = await scraper.fetchWithRetry(hotel, checkIn, checkOut, 0);
      assert.equal(attempts, 1, '预算为 0 时不新增重试轮');
      assert.deepEqual(delays, []);
      assert.equal(res.ok, false);
    });
  });

  it('拒绝类链路错误一次即死，且未排入任何退避等待', async () => {
    await withFastTimers(async (delays) => {
      const scraper = freshScraper();
      let attempts = 0;
      scraper.fetchHotelData = async () => {
        attempts += 1;
        throw chainErr('ECONNRESET');
      };
      const res = await scraper.fetchWithRetry(hotel, checkIn, checkOut);
      assert.equal(attempts, 1, '拒绝类错误不得消耗重试预算，也没有挂起的退避定时器');
      assert.deepEqual(delays, []);
      assert.equal(res.ok, false);
      assert.match(String(res.error), /SCRAPE_CHAIN_FAILED/);
    });
  });

  it('预算耗尽后的返回形状兼容队列，且不携带 URL/headers/响应体', async () => {
    await withFastTimers(async (delays) => {
      const scraper = freshScraper();
      let attempts = 0;
      scraper.fetchHotelData = async () => {
        attempts += 1;
        throw chainErr('ENOTFOUND', {
          url: 'https://h5.example.com/api?token=SECRET_TOKEN',
          headers: { cookie: 'session=SECRET_COOKIE' },
          response: { status: 502, body: 'SECRET_BODY' },
        });
      };
      const res = await scraper.fetchWithRetry(hotel, checkIn, checkOut, 1);
      assert.equal(attempts, 2);
      assert.deepEqual(delays, [2000]);
      assert.deepEqual(Object.keys(res).sort(), ['error', 'meta', 'ok'], '顶层形状与既有契约一致');
      assert.equal(res.ok, false);
      assert.equal(typeof res.error, 'string');
      assert.match(res.error, /SCRAPE_CHAIN_FAILED/);
      assert.deepEqual(
        Object.keys(res.meta).sort(),
        ['authCode', 'channelChain', 'channelUsed', 'cooldownHit'],
        'meta 保留既有三字段 + T4 会话码透传字段（authCode 默认空串，非 ctrip 错误不携带额外信息）',
      );
      assert.equal(res.meta.authCode, '', '非会话类错误 authCode 必须为空串（不误触发重绑）');
      assert.deepEqual(res.meta.channelChain, ['H5', 'PC']);
      assert.equal(res.meta.channelUsed, 'jj_h5');
      assert.equal(res.meta.cooldownHit, false);
      const serialized = JSON.stringify(res);
      for (const secret of ['SECRET_TOKEN', 'SECRET_COOKIE', 'SECRET_BODY', 'h5.example.com', 'session=']) {
        assert.ok(!serialized.includes(secret), `返回结果不应包含敏感内容 ${secret}`);
      }
    });
  });
});
