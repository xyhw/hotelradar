import assert from 'node:assert/strict';
import { before, after, beforeEach, test } from 'node:test';
import ScrapeJob from '../src/models/ScrapeJob.mjs';
import { connectTestDb, disconnectTestDb, isPg } from '../test-support/db.mjs';
import { enqueueScrapeJob, recoverExpiredScrapeJobs, _claimNextJob, SCRAPE_JOB_LEASE_MS, scrapeJobDedupeKey } from '../src/services/scrapeQueue.mjs';
import { updateLeasedScrapeJob, assertScrapeJobLease } from '../src/services/scrapeJobLease.mjs';
import { whereFromPartial } from '../src/db/postgres/syncIndexes.mjs';

const base = {
  userId: '507f1f77bcf86cd799439011', hotelId: 'ctrip:123', providerId: 'ctrip',
  source: 'scheduler', jobType: 'main', checkIn: '2099-01-01', checkOut: '2099-01-02',
};
before(async () => {
  await connectTestDb();
  if (isPg) {
    const { query } = await import('../src/db/postgres/connection.mjs');
    const { migrateAddColumns, migrateAddIndexes } = await import('../src/db/postgres/migrate.mjs');
    await migrateAddColumns();
    await migrateAddIndexes();
    await query('TRUNCATE scrape_jobs CASCADE');
  } else {
    await ScrapeJob.syncIndexes();
  }
});
beforeEach(async () => { await ScrapeJob.deleteMany({}); });
after(disconnectTestDb);

test('sequential producers reuse queued and running tasks regardless of source', async () => {
  const first = await enqueueScrapeJob(base);
  const second = await enqueueScrapeJob({ ...base, source: 'manual', priority: 1 });
  assert.equal(String(first._id), String(second._id));
  const claimed = await _claimNextJob('ctrip');
  assert.ok(claimed.leaseToken);
  assert.ok(new Date(claimed.leaseExpiresAt) > new Date());
  assert.equal(String((await enqueueScrapeJob(base))._id), String(first._id));
  assert.equal(await ScrapeJob.countDocuments({}), 1);
});

test('parallel producers are fenced by the unique active-key index', async () => {
  const jobs = await Promise.all(Array.from({ length: 20 }, () => enqueueScrapeJob(base)));
  assert.equal(new Set(jobs.map(j => String(j._id))).size, 1);
  assert.equal(await ScrapeJob.countDocuments({}), 1);
});

test('terminal tasks permit new work even if a legacy terminal path retained its key', async () => {
  const first = await enqueueScrapeJob(base);
  await ScrapeJob.updateOne({ _id: first._id }, { $set: { status: 'success' } });
  const second = await enqueueScrapeJob(base);
  assert.notEqual(String(first._id), String(second._id));
  await ScrapeJob.updateOne({ _id: second._id }, { $set: { status: 'failed' } });
  assert.notEqual(String((await enqueueScrapeJob(base))._id), String(second._id));
});

test('business keys distinguish users, dates, job type and derived writeback targets', () => {
  const key = scrapeJobDedupeKey(base);
  for (const change of [
    { userId: 'other' }, { checkIn: '2099-01-02' }, { checkOut: '2099-01-03' },
    { hotelId: 'ctrip:456' }, { jobType: 'competitor' },
  ]) assert.notEqual(scrapeJobDedupeKey({ ...base, ...change }), key);
  assert.notEqual(
    scrapeJobDedupeKey({ ...base, jobType: 'competitor', parentJobId: 'a' }),
    scrapeJobDedupeKey({ ...base, jobType: 'competitor', parentJobId: 'b' }),
  );
});

test('legacy active task without a key is reused and backfilled', async () => {
  const legacy = await ScrapeJob.create(base);
  assert.equal(String((await enqueueScrapeJob(base))._id), String(legacy._id));
  assert.equal((await ScrapeJob.findById(legacy._id).lean()).activeDedupeKey, scrapeJobDedupeKey(base));
});

test('tasks without dates do not collide on an empty dedupe key', async () => {
  await enqueueScrapeJob({ ...base, checkIn: '', checkOut: '' });
  await enqueueScrapeJob({ ...base, checkIn: '', checkOut: '' });
  assert.equal(await ScrapeJob.countDocuments({}), 2);
});

test('expired desktop lease is requeued once; new claim invalidates old worker', async () => {
  const enqueued = await enqueueScrapeJob(base);
  const old = await _claimNextJob('ctrip');
  await ScrapeJob.updateOne({ _id: old._id }, { $set: { leaseExpiresAt: new Date(Date.now() - 1) } });
  assert.equal(await recoverExpiredScrapeJobs(), 1);
  assert.equal(await recoverExpiredScrapeJobs(), 0);
  const queued = await ScrapeJob.findById(enqueued._id).lean();
  assert.equal(queued.status, 'queued');
  assert.equal(queued.retryCount, 1);
  assert.equal(queued.leaseToken, '');
  assert.equal(queued.activeDedupeKey, scrapeJobDedupeKey(base));
  const fresh = await _claimNextJob('ctrip');
  assert.notEqual(fresh.leaseToken, old.leaseToken);
  await assert.rejects(updateLeasedScrapeJob(ScrapeJob, old, { status: 'success' }), { code: 'JOB_LEASE_LOST' });
  await assert.rejects(updateLeasedScrapeJob(ScrapeJob, old, { status: 'failed' }), { code: 'JOB_LEASE_LOST' });
  await assertScrapeJobLease(ScrapeJob, fresh);
  await updateLeasedScrapeJob(ScrapeJob, fresh, { status: 'success', activeDedupeKey: null, leaseToken: '', leaseExpiresAt: null });
  assert.equal((await ScrapeJob.findById(old._id).lean()).status, 'success');
});

test('live leases are not recovered; expired check-in tasks become terminal', async () => {
  await enqueueScrapeJob(base);
  const live = await _claimNextJob('ctrip');
  assert.equal(await recoverExpiredScrapeJobs(), 0);
  await ScrapeJob.updateOne({ _id: live._id }, { $set: { checkIn: '2000-01-01', leaseExpiresAt: new Date(0) } });
  assert.equal(await recoverExpiredScrapeJobs(), 1);
  const failed = await ScrapeJob.findById(live._id).lean();
  assert.equal(failed.status, 'failed');
  assert.equal(failed.errorCode, 'EXPIRED');
  assert.equal(failed.activeDedupeKey, null);
});

test('legacy running task with missing lease fields is recovered', async () => {
  const job = await ScrapeJob.create({ ...base, status: 'running', startedAt: new Date(Date.now() - SCRAPE_JOB_LEASE_MS - 1000) });
  if (!isPg) await ScrapeJob.collection.updateOne({ _id: job._id }, { $unset: { leaseToken: 1, leaseExpiresAt: 1 } });
  assert.equal(await recoverExpiredScrapeJobs(), 1);
  assert.equal((await ScrapeJob.findById(job._id).lean()).status, 'queued');
});

test('exhausted cloud lease clears its active key', async () => {
  const job = await ScrapeJob.create({ ...base, providerId: 'huazhu', status: 'running', retryCount: 999,
    leaseToken: 'expired', leaseExpiresAt: new Date(0), activeDedupeKey: 'cloud-key' });
  assert.equal(await recoverExpiredScrapeJobs(), 1);
  const failed = await ScrapeJob.findById(job._id).lean();
  assert.equal(failed.status, 'failed');
  assert.equal(failed.activeDedupeKey, null);
});

test('Mongo active-key predicate maps to the equivalent PostgreSQL partial index', () => {
  assert.equal(whereFromPartial({ activeDedupeKey: { $type: 'string' }, status: { $in: ['queued', 'running'] } }),
    ' WHERE "active_dedupe_key" IS NOT NULL AND "status" IN (\'queued\', \'running\')');
});
