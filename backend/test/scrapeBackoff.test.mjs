import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import MonitorList from '../src/models/MonitorList.mjs';
import { rawMongooseModel } from '../test-support/db.mjs';
import {
  BACKOFF_BASE_MS,
  BACKOFF_MAX_MS,
  computeBackoffMs,
  isBackedOff,
  isRetriableErrorCode,
  isSessionWallErrorCode,
  recordScrapeFailureBackoff,
  resetScrapeBackoff,
} from '../src/services/scrapeBackoff.mjs';

describe('scrape failure backoff (P1-d)', () => {
  it('doubles backoff from the 4h revisit interval, capped at 24h', () => {
    assert.equal(computeBackoffMs(1), BACKOFF_BASE_MS);
    assert.equal(computeBackoffMs(2), 2 * BACKOFF_BASE_MS);
    assert.equal(computeBackoffMs(3), 4 * BACKOFF_BASE_MS);
    assert.equal(computeBackoffMs(4), BACKOFF_MAX_MS);
    assert.equal(computeBackoffMs(9), BACKOFF_MAX_MS);
    assert.equal(computeBackoffMs(0), 0);
    assert.equal(BACKOFF_BASE_MS, 4 * 60 * 60 * 1000);
    assert.equal(BACKOFF_MAX_MS, 24 * 60 * 60 * 1000);
  });

  it('counts only whitelisted transient error codes', () => {
    for (const code of ['TIMEOUT', 'NETWORK', 'RATE_LIMIT', 'UPSTREAM_5XX', 'EMPTY_ROOM_LIST', 'API_BLOCKED']) {
      assert.ok(isRetriableErrorCode(code), code);
    }
    assert.ok(isRetriableErrorCode('rate_limit'));
    assert.ok(!isRetriableErrorCode('CTRIP_LOGIN_WALL'));
    assert.ok(!isRetriableErrorCode('CTRIP_NO_SESSION'));
    assert.ok(!isRetriableErrorCode('SCRAPE_FAILED'));
    assert.ok(!isRetriableErrorCode('SCRAPE_CHAIN_FAILED'));
    assert.ok(!isRetriableErrorCode(''));
    assert.ok(!isRetriableErrorCode(null));
  });

  it('treats session wall codes as a distinct non-backoff class', () => {
    assert.ok(isSessionWallErrorCode('CTRIP_LOGIN_WALL'));
    assert.ok(isSessionWallErrorCode('ctrip_no_session'));
    assert.ok(!isSessionWallErrorCode('RATE_LIMIT'));
    assert.ok(!isSessionWallErrorCode(''));
  });

  it('gates scheduler eligibility by nextEligibleAt', () => {
    const now = 1_000_000_000;
    assert.ok(isBackedOff({ scrapeNextEligibleAt: new Date(now + 1) }, now));
    assert.ok(!isBackedOff({ scrapeNextEligibleAt: new Date(now - 1) }, now));
    assert.ok(!isBackedOff({ scrapeNextEligibleAt: null }, now));
    assert.ok(!isBackedOff({}, now));
  });

  it('stores backoff fields on the MonitorList model contract', () => {
    const row = new (rawMongooseModel('MonitorList'))({
      userId: '507f1f77bcf86cd799439011',
      hotelId: 'ctrip:1001',
      scrapeConsecutiveFailures: 2,
      scrapeNextEligibleAt: new Date('2026-10-24T00:00:00Z'),
    });
    assert.equal(row.scrapeConsecutiveFailures, 2);
    assert.ok(row.scrapeNextEligibleAt instanceof Date);
  });
});

describe('scrape backoff persistence', () => {
  function makeFakeModel(rows) {
    return {
      async findOne(query) {
        return rows.find((r) => String(r.userId) === String(query.userId) && r.hotelId === query.hotelId) || null;
      },
    };
  }

  it('increments failures and sets nextEligibleAt for retriable failures', async () => {
    const row = {
      userId: 'u1',
      hotelId: 'ctrip:1',
      scrapeConsecutiveFailures: 1,
      scrapeNextEligibleAt: null,
      saveCalls: 0,
      async save() { this.saveCalls += 1; },
    };
    const model = makeFakeModel([row]);
    const now = 1_000_000;
    const result = await recordScrapeFailureBackoff({ userId: 'u1', hotelId: 'ctrip:1', errorCode: 'RATE_LIMIT', model, now });

    assert.equal(result.failures, 2);
    assert.equal(result.nextEligibleAt.getTime(), now + 2 * BACKOFF_BASE_MS);
    assert.equal(row.scrapeConsecutiveFailures, 2);
    assert.equal(row.saveCalls, 1);
  });

  it('ignores session wall and non-whitelisted codes', async () => {
    const row = {
      userId: 'u1',
      hotelId: 'ctrip:1',
      scrapeConsecutiveFailures: 0,
      scrapeNextEligibleAt: null,
      save: async () => { throw new Error('should not save'); },
    };
    const model = makeFakeModel([row]);

    assert.equal(await recordScrapeFailureBackoff({ userId: 'u1', hotelId: 'ctrip:1', errorCode: 'CTRIP_LOGIN_WALL', model }), null);
    assert.equal(await recordScrapeFailureBackoff({ userId: 'u1', hotelId: 'ctrip:1', errorCode: 'CTRIP_NO_SESSION', model }), null);
    assert.equal(await recordScrapeFailureBackoff({ userId: 'u1', hotelId: 'ctrip:1', errorCode: 'SCRAPE_FAILED', model }), null);
    assert.equal(row.scrapeConsecutiveFailures, 0);
  });

  it('resets backoff on success', async () => {
    const row = {
      userId: 'u1',
      hotelId: 'ctrip:1',
      scrapeConsecutiveFailures: 2,
      scrapeNextEligibleAt: new Date(),
      saveCalls: 0,
      async save() { this.saveCalls += 1; },
    };
    const model = makeFakeModel([row]);

    assert.ok(await resetScrapeBackoff({ userId: 'u1', hotelId: 'ctrip:1', model }));
    assert.equal(row.scrapeConsecutiveFailures, 0);
    assert.equal(row.scrapeNextEligibleAt, null);
    assert.equal(row.saveCalls, 1);
  });

  it('skips the reset save when the row is already clean', async () => {
    const row = {
      userId: 'u1',
      hotelId: 'ctrip:1',
      scrapeConsecutiveFailures: 0,
      scrapeNextEligibleAt: null,
      save: async () => { throw new Error('should not save'); },
    };
    const model = makeFakeModel([row]);
    assert.equal(await resetScrapeBackoff({ userId: 'u1', hotelId: 'ctrip:1', model }), null);
  });

  it('no-ops when the monitor row is missing', async () => {
    const model = makeFakeModel([]);
    assert.equal(await recordScrapeFailureBackoff({ userId: 'x', hotelId: 'y', errorCode: 'TIMEOUT', model }), null);
    assert.equal(await resetScrapeBackoff({ userId: 'x', hotelId: 'y', model }), null);
  });
});
