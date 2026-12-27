import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import '../src/models/ScrapeJob.mjs';
import { rawMongooseModel } from '../test-support/db.mjs';

const ScrapeJob = rawMongooseModel('ScrapeJob');

describe('unified scrape queue model contract', () => {
  it('records per-competitor outcomes separately from the aggregate job state', () => {
    const job = new ScrapeJob({
      userId: '507f1f77bcf86cd799439011',
      hotelId: 'WYN4500008',
      source: 'competitor',
      jobType: 'competitor',
      providerId: 'jinjiang',
      competitorHotelIds: ['JJ61230', 'XRH000033'],
      competitorResults: [
        { hotelId: 'JJ61230', status: 'success', observedAt: new Date('2026-10-30T10:00:00Z'), minPrice: 280 },
        { hotelId: 'XRH000033', status: 'failed', errorCode: 'UPSTREAM_TIMEOUT' },
      ],
    });

    assert.equal(job.competitorResults.length, 2);
    assert.equal(job.competitorResults[0].status, 'success');
    assert.equal(job.competitorResults[0].minPrice, 280);
    assert.equal(job.competitorResults[1].status, 'failed');
    assert.equal(job.competitorResults[1].errorCode, 'UPSTREAM_TIMEOUT');
  });

  it('validates supported per-competitor outcome states', () => {
    const job = new ScrapeJob({
      userId: '507f1f77bcf86cd799439011',
      hotelId: 'WYN4500008',
      source: 'competitor',
      jobType: 'competitor',
      providerId: 'jinjiang',
      competitorResults: [{ hotelId: 'JJ61230', status: 'stale' }],
    });
    const validation = job.validateSync();
    assert.equal(validation, undefined);
  });

  it('routes main and competitor jobs by providerId in one queue', () => {
    const main = new ScrapeJob({
      userId: '507f1f77bcf86cd799439011',
      hotelId: 'WYN4500008',
      hotelName: '维也纳酒店',
      source: 'scheduler',
      jobType: 'main',
      providerId: 'jinjiang',
    });
    const competitor = new ScrapeJob({
      userId: '507f1f77bcf86cd799439011',
      hotelId: 'WYN4500008',
      hotelName: '维也纳酒店',
      source: 'competitor',
      jobType: 'competitor',
      providerId: 'jinjiang',
      competitorHotelIds: ['JJ61230', 'XRH000033', 'JJJD1691217'],
    });

    assert.equal(main.status, 'queued');
    assert.equal(main.providerId, competitor.providerId);
    assert.equal(competitor.competitorHotelIds.length, 3);
  });

  it('stores shared subscribers on one main job', () => {
    const job = new ScrapeJob({
      userId: '507f1f77bcf86cd799439011',
      hotelId: 'WYN4514502',
      source: 'scheduler',
      jobType: 'main',
      providerId: 'jinjiang',
      sharedUserIds: [
        '507f1f77bcf86cd799439011',
        '507f191e810c19729de860ea',
      ],
    });

    assert.equal(job.sharedUserIds.length, 2);
  });

  it('links derived jobs to their parent main job and target record', () => {
    const parentJobId = '507f1f77bcf86cd799439011';
    const targetScrapeRecordId = '507f191e810c19729de860ea';
    const job = new ScrapeJob({
      userId: '507f191e810c19729de860eb',
      hotelId: 'huazhu:9011845',
      source: 'future7d',
      jobType: 'future7d',
      providerId: 'huazhu',
      parentJobId,
      targetScrapeRecordId,
    });

    assert.equal(String(job.parentJobId), parentJobId);
    assert.equal(String(job.targetScrapeRecordId), targetScrapeRecordId);
    assert.equal(job.priority, 0);
  });

  it('stores multi-target future7d records and writeback counters', () => {
    const targetScrapeRecordIds = [
      '507f191e810c19729de860ea',
      '507f1f77bcf86cd799439012',
      '507f1f77bcf86cd799439013',
      '507f1f77bcf86cd799439014',
    ];
    const job = new ScrapeJob({
      userId: '507f1f77bcf86cd799439011',
      hotelId: 'WYN4514502',
      source: 'future7d',
      jobType: 'future7d',
      providerId: 'jinjiang',
      parentJobId: '507f1f77bcf86cd799439015',
      targetScrapeRecordId: targetScrapeRecordIds[0],
      targetScrapeRecordIds,
    });

    assert.deepEqual(job.targetScrapeRecordIds.map(String), targetScrapeRecordIds);
    assert.equal(job.writeSuccessCount, 0);
    assert.equal(job.writeFailureCount, 0);
    assert.deepEqual(job.writeErrors, []);
  });

  it('keeps historical single-target future7d jobs compatible', () => {
    const targetScrapeRecordId = '507f191e810c19729de860ea';
    const job = new ScrapeJob({
      userId: '507f1f77bcf86cd799439011',
      hotelId: 'WYN4514502',
      source: 'future7d',
      jobType: 'future7d',
      providerId: 'jinjiang',
      targetScrapeRecordId,
    });

    assert.equal(String(job.targetScrapeRecordId), targetScrapeRecordId);
    assert.deepEqual(job.targetScrapeRecordIds, []);
  });

  it('enforces a unique partial index for active task dedupe keys', () => {
    const match = ScrapeJob.schema.indexes().find(([fields, options]) => fields.activeDedupeKey === 1 && options?.unique);
    assert.ok(match);
    assert.equal(match[1].name, 'uq_scrape_job_active_key');
    assert.deepEqual(match[1].partialFilterExpression, {
      activeDedupeKey: { $type: 'string' }, status: { $in: ['queued', 'running'] },
    });
  });

  it('enforces a unique partial index for active future7d jobs per parent', () => {
    const indices = ScrapeJob.schema.indexes();
    const match = indices.find(([fields, options]) =>
      fields.parentJobId === 1 && fields.jobType === 1 && options?.unique
    );
    assert.ok(match, 'should have unique index on {parentJobId, jobType}');
    assert.equal(match[1].unique, true);
    assert.deepEqual(match[1].partialFilterExpression, {
      jobType: 'future7d',
      status: { $in: ['queued', 'running', 'success'] },
    });
  });
});
