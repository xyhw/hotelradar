import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import ScrapeJob from '../src/models/ScrapeJob.mjs';
import { rawMongooseModel } from '../test-support/db.mjs';
import { normalizeProviderContext } from '../src/services/providerCatalog.mjs';
import {
  calculateScrapeLatencyStats,
  calculateHotelDailyRequestStats,
  calculateProviderJobTypeStats,
  calculateWindowErrorCodeStats,
  calculateTopFailingHotels,
} from '../src/services/scrapeStats.mjs';

describe('scrape observability statistics', () => {
  it('calculates p50 and p95 from scrape duration, falling back to legacy duration', () => {
    const result = calculateScrapeLatencyStats([
      { status: 'success', scrapeDurationMs: 10, durationMs: 100 },
      { status: 'success', scrapeDurationMs: 20, durationMs: 200 },
      { status: 'success', durationMs: 300 },
      { status: 'failed', scrapeDurationMs: 999, durationMs: 999 },
      { status: 'success', scrapeDurationMs: -1, durationMs: 400 },
    ]);

    assert.deepEqual(result, { count: 3, p50Ms: 20, p95Ms: 300 });
  });

  it('calculates the maximum requests for one hotel in any local day', () => {
    const result = calculateHotelDailyRequestStats([
      { hotelId: 'ctrip:1', queuedAt: '2026-10-23T01:00:00.000Z' },
      { hotelId: 'ctrip:1', queuedAt: '2026-10-23T02:00:00.000Z' },
      { hotelId: 'ctrip:1', queuedAt: '2026-10-24T02:00:00.000Z' },
      { hotelId: 'huazhu:2', queuedAt: '2026-10-23T02:00:00.000Z' },
      { hotelId: '', queuedAt: '2026-10-23T03:00:00.000Z' },
    ]);

    assert.deepEqual(result, {
      hotelCount: 2,
      maxRequestsPerHotelPerDay: 2,
      dailyQuota: 500,
      topHotels: [
        { hotelId: 'ctrip:1', requests: 2 },
        { hotelId: 'huazhu:2', requests: 1 },
      ],
    });
  });

  it('returns empty latency and request metrics for empty input', () => {
    assert.deepEqual(calculateScrapeLatencyStats([]), { count: 0, p50Ms: null, p95Ms: null });
    assert.deepEqual(calculateHotelDailyRequestStats([]), {
      hotelCount: 0,
      maxRequestsPerHotelPerDay: 0,
      dailyQuota: 500,
      topHotels: [],
    });
  });

  it('breaks down success rate by provider and job type, excluding orphaned from real failures', () => {
    const result = calculateProviderJobTypeStats([
      { providerId: 'ctrip', jobType: 'main', status: 'success' },
      { providerId: 'ctrip', jobType: 'main', status: 'success' },
      { providerId: 'ctrip', jobType: 'main', status: 'failed', errorCode: 'RATE_LIMIT' },
      { providerId: 'ctrip', jobType: 'main', status: 'failed', errorCode: 'ORPHANED' },
      { providerId: 'huazhu', jobType: 'competitor', status: 'failed', errorCode: 'TIMEOUT' },
      { providerId: 'huazhu', jobType: 'competitor', status: 'queued' },
    ]);

    assert.deepEqual(result, [
      { providerId: 'ctrip', jobType: 'main', total: 4, success: 2, failed: 1, orphaned: 1, successRate: 66.7 },
      { providerId: 'huazhu', jobType: 'competitor', total: 2, success: 0, failed: 1, orphaned: 0, successRate: 0 },
    ]);
  });

  it('distributes window error codes across failed jobs', () => {
    const result = calculateWindowErrorCodeStats([
      { status: 'failed', errorCode: 'RATE_LIMIT' },
      { status: 'failed', errorCode: 'RATE_LIMIT' },
      { status: 'failed', errorCode: '' },
      { status: 'failed' },
      { status: 'success', errorCode: 'RATE_LIMIT' },
    ]);

    assert.deepEqual(result, [
      { errorCode: 'RATE_LIMIT', count: 2 },
      { errorCode: 'UNKNOWN', count: 2 },
    ]);
  });

  it('ranks top failing hotels and skips orphaned jobs', () => {
    const result = calculateTopFailingHotels([
      { status: 'failed', errorCode: 'RATE_LIMIT', hotelId: 'ctrip:1', hotelName: 'A' },
      { status: 'failed', errorCode: 'RATE_LIMIT', hotelId: 'ctrip:1', hotelName: 'A' },
      { status: 'failed', errorCode: 'ORPHANED', hotelId: 'ctrip:1', hotelName: 'A' },
      { status: 'failed', errorCode: 'TIMEOUT', hotelId: 'huazhu:2', hotelName: 'B' },
      { status: 'success', hotelId: 'jinjiang:3', hotelName: 'C' },
    ]);

    assert.deepEqual(result, [
      { hotelId: 'ctrip:1', hotelName: 'A', failed: 2 },
      { hotelId: 'huazhu:2', hotelName: 'B', failed: 1 },
    ]);
  });
});

describe('scrape provider metadata', () => {
  it('preserves ctrip and huazhu provider in normalized context', () => {
    assert.equal(normalizeProviderContext({ hotelId: 'ctrip:1001', providerId: 'ctrip' }).providerId, 'ctrip');
    assert.equal(normalizeProviderContext({ hotelId: 'huazhu:2002' }).providerId, 'huazhu');
  });

  it('stores pure scrape duration in the ScrapeJob model contract', () => {
    const job = new (rawMongooseModel('ScrapeJob'))({
      userId: '507f1f77bcf86cd799439011',
      hotelId: 'ctrip:1001',
      source: 'manual',
      jobType: 'main',
      providerId: 'ctrip',
      scrapeDurationMs: 1234,
    });

    assert.equal(job.scrapeDurationMs, 1234);
  });
});
