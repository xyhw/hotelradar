import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import '../src/models/ScrapeJob.mjs';
import { rawMongooseModel } from '../test-support/db.mjs';

const ScrapeJob = rawMongooseModel('ScrapeJob');

describe('ScrapeJob model', () => {
  it('allows future7d as a scrape source', () => {
    const enumValues = ScrapeJob.schema.path('source')?.enumValues || [];
    assert.ok(enumValues.includes('future7d'));
  });

  it('allows competitor as a scrape source', () => {
    const enumValues = ScrapeJob.schema.path('source')?.enumValues || [];
    assert.ok(enumValues.includes('competitor'));
  });

  it('supports jobType field with main/competitor/future7d', () => {
    const enumValues = ScrapeJob.schema.path('jobType')?.enumValues || [];
    assert.deepEqual(enumValues, ['main', 'competitor', 'future7d']);
    assert.equal(ScrapeJob.schema.path('jobType')?.options.default, 'main');
  });

  it('supports providerId field for queue routing', () => {
    const providerPath = ScrapeJob.schema.path('providerId');
    assert.ok(providerPath, 'providerId field should exist');
    assert.equal(providerPath?.options.default, '');
  });

  it('supports parentJobId and competitorHotelIds for derived jobs', () => {
    assert.ok(ScrapeJob.schema.path('parentJobId'), 'parentJobId field should exist');
    assert.ok(ScrapeJob.schema.path('competitorHotelIds'), 'competitorHotelIds field should exist');
  });

  it('supports priority field defaulting to 0', () => {
    const priorityPath = ScrapeJob.schema.path('priority');
    assert.ok(priorityPath, 'priority field should exist');
    assert.equal(priorityPath?.options.default, 0);
  });
});
