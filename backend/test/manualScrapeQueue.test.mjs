import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { connectTestDb, disconnectTestDb, resetTables } from '../test-support/db.mjs';

const serviceUrl = new URL('../src/services/scrapeService.mjs', import.meta.url).href;

test('manual scrape bypasses a closed window and queues with Shanghai business date', async () => {
  const { triggerScrape } = await import('../src/services/scrapeService.mjs');
  const captured = [];
  const ids = await triggerScrape(
    { _id: 'manual-window-test-user' },
    [{ hotelId: 'manual-window-test-hotel', name: 'Manual Window Test', providerId: 'jinjiang' }],
    {
      manual: true,
      isWindowOpen: async () => false,
      enqueueScrapeJob: async (payload) => { captured.push(payload); return { _id: 'manual-job-1' }; },
    },
  );
  assert.deepEqual(ids, ['manual-job-1']);
  assert.equal(captured.length, 1);
  assert.equal(captured[0].source, 'manual');
  assert.equal(captured[0].checkIn, new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date()));
});

test('scheduler respects a closed window and does not enqueue', async () => {
  const { triggerScrape } = await import('../src/services/scrapeService.mjs');
  let enqueued = false;
  const ids = await triggerScrape(
    { _id: 'scheduler-window-test-user' },
    [{ hotelId: 'scheduler-window-test-hotel', providerId: 'jinjiang' }],
    { isWindowOpen: async () => false, enqueueScrapeJob: async () => { enqueued = true; return { _id: 'should-not-exist' }; } },
  );
  assert.deepEqual(ids, []);
  assert.equal(enqueued, false);
});

test('disabled queue rejects manual requests with a service error', () => {
  const source = `
    import { triggerScrape } from ${JSON.stringify(serviceUrl)};
    const user = { _id: 'u' }; const hotels = [{ hotelId: 'h', providerId: 'jinjiang' }];
    try { await triggerScrape(user, hotels, { manual: true }); process.exit(2); }
    catch (e) { if (e.status !== 503 || !e.message.includes('未入队')) process.exit(3); }
    const ids = await triggerScrape(user, hotels, { manual: false });
    if (!Array.isArray(ids) || ids.length) process.exit(4);
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', source], {
    encoding: 'utf8',
    env: { ...process.env, SCRAPE_QUEUE_DISABLED: 'true' },
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
});
