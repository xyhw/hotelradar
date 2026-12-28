import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { connectTestDb, disconnectTestDb, isPg } from '../test-support/db.mjs';

let query, migrateAddIndexes, PgScrapeJob;
let safeTestDb = false;
before(async () => {
  if (!isPg) return;
  await connectTestDb();
  ({ query } = await import('../src/db/postgres/connection.mjs'));
  const db = await query('SELECT current_database() AS name');
  assert.equal(db.rows[0].name, 'hotelradar_test', 'index migration fixtures must only run in the isolated test database');
  safeTestDb = true;
  const migration = await import('../src/db/postgres/migrate.mjs');
  migrateAddIndexes = migration.migrateAddIndexes;
  await migration.migrateAddColumns();
  ({ PgScrapeJob } = await import('../src/db/postgres/models.mjs'));
});
beforeEach(async () => {
  if (!isPg) return;
  await query('TRUNCATE scrape_jobs CASCADE');
  await query('DROP INDEX IF EXISTS uq_job_parent_type');
  await query('DROP INDEX IF EXISTS uq_scrape_jobs_parent_job_id_job_type_p');
});
after(async () => {
  if (!isPg) return;
  if (!safeTestDb) { await disconnectTestDb(); return; }
  try {
    await query('TRUNCATE scrape_jobs CASCADE');
    await migrateAddIndexes();
  } finally {
    await disconnectTestDb();
  }
});

async function index(name) {
  const result = await query(`SELECT indexdef, to_regclass(quote_ident(schemaname) || '.' || quote_ident(indexname))::oid AS oid
    FROM pg_indexes WHERE schemaname = current_schema() AND tablename = 'scrape_jobs' AND indexname = $1`, [name]);
  return result.rows[0];
}
const base = {
  userId: '507f1f77bcf86cd799439011', hotelId: 'idx-test-hotel', source: 'future7d',
  providerId: 'huazhu', jobType: 'future7d', parentJobId: '507f1f77bcf86cd799439012',
};

test('PG migration preserves failed/success history and constrains only queued/running/success future7d', { skip: !isPg }, async () => {
  await PgScrapeJob.create({ ...base, status: 'failed' });
  await PgScrapeJob.create({ ...base, status: 'failed' });
  await PgScrapeJob.create({ ...base, status: 'success' });
  await migrateAddIndexes();
  const current = await index('uq_job_parent_type');
  assert.ok(current);
  assert.match(current.indexdef, /UNIQUE INDEX/i);
  assert.match(current.indexdef, /parent_job_id.*job_type/i);
  assert.match(current.indexdef, /job_type\s*=\s*'future7d'/i);
  assert.match(current.indexdef, /status.*queued.*running.*success/i);
  assert.equal(await PgScrapeJob.countDocuments({}), 3, 'migration must not delete historical jobs');
  await assert.rejects(() => PgScrapeJob.create({ ...base, status: 'queued' }), /duplicate|unique/i);
  const active = { ...base, parentJobId: '507f1f77bcf86cd799439013' };
  await PgScrapeJob.create({ ...active, status: 'queued' });
  for (const status of ['running', 'success']) {
    await assert.rejects(() => PgScrapeJob.create({ ...active, status }), /duplicate|unique/i);
  }
  await PgScrapeJob.create({ ...active, status: 'failed' });
  for (let i = 0; i < 2; i++) {
    await PgScrapeJob.create({ ...base, jobType: 'competitor', status: 'success' });
    await PgScrapeJob.create({ ...base, parentJobId: null, status: 'queued' });
  }
});

test('PG migration replaces stale indexes once and model sync retains the canonical index', { skip: !isPg }, async () => {
  await query('CREATE UNIQUE INDEX uq_job_parent_type ON scrape_jobs (parent_job_id, job_type) WHERE parent_job_id IS NOT NULL');
  await query(`CREATE UNIQUE INDEX uq_scrape_jobs_parent_job_id_job_type_p ON scrape_jobs (parent_job_id, job_type)
    WHERE job_type = 'future7d' AND status IN ('queued', 'running', 'success')`);
  await query('DROP INDEX IF EXISTS uq_scrape_job_active_key');
  await query('CREATE UNIQUE INDEX uq_scrape_job_active_key ON scrape_jobs (active_dedupe_key) WHERE active_dedupe_key IS NOT NULL');
  const oldParent = await index('uq_job_parent_type');
  const oldActive = await index('uq_scrape_job_active_key');
  await migrateAddIndexes();
  const parent = await index('uq_job_parent_type');
  const active = await index('uq_scrape_job_active_key');
  assert.notEqual(parent.oid, oldParent.oid);
  assert.notEqual(active.oid, oldActive.oid);
  assert.equal(await index('uq_scrape_jobs_parent_job_id_job_type_p'), undefined);
  await migrateAddIndexes();
  const { syncPgIndexes } = await import('../src/db/postgres/syncIndexes.mjs');
  const result = await syncPgIndexes();
  assert.deepEqual(result.failed, []);
  assert.equal((await index('uq_job_parent_type')).oid, parent.oid, 'restarts must not rebuild a current index');
  assert.equal((await index('uq_scrape_job_active_key')).oid, active.oid);
  assert.equal(await index('uq_scrape_jobs_parent_job_id_job_type_p'), undefined, 'sync must not recreate the equivalent duplicate index');
});

test('PG index replacement rolls back the old constraint if the new one cannot be built', { skip: !isPg }, async () => {
  await query(`CREATE UNIQUE INDEX uq_job_parent_type ON scrape_jobs (parent_job_id, job_type) WHERE job_type = 'main'`);
  const old = await index('uq_job_parent_type');
  await PgScrapeJob.create({ ...base, status: 'queued' });
  await PgScrapeJob.create({ ...base, status: 'running' });
  const warnings = [];
  const warn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    await migrateAddIndexes();
  } finally {
    console.warn = warn;
  }
  assert.ok(warnings.some(w => /uq_job_parent_type/.test(w)), 'migration must report the constraint failure');
  assert.equal((await index('uq_job_parent_type')).oid, old.oid, 'failed replacement must restore the original constraint');
  assert.equal(await PgScrapeJob.countDocuments({}), 2, 'migration must never delete conflicting history');
});
