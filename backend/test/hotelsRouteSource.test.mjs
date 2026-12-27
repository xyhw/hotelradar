import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const routeSource = readFileSync(new URL('../src/routes/hotels.mjs', import.meta.url), 'utf8');

describe('hotels route source', () => {
  it('uses the exported nearby candidate normalizer in monitor add flow', () => {
    assert.equal(routeSource.includes('normalizeNearbyCandidates('), false);
    assert.equal(routeSource.includes('normalizeNearbyCandidateRows('), true);
  });

  it('monitor add flow resolves jinjiang cityCode fallback by city name (②-a)', () => {
    assert.equal(
      routeSource.includes("import { resolveCityCodeSafe } from '../utils/city-codes.mjs';"),
      true,
      '须从 utils/city-codes 引入城市码兜底解析',
    );
    assert.equal(routeSource.includes('await resolveCityCodeSafe('), true, 'POST /monitor 须按城市名兜底解析');
  });

  it('GET competitors exposes hasGeo for H5 no-coordinate empty state (②-6)', () => {
    assert.equal(routeSource.includes('hasGeo'), true, 'GET /monitor/:hotelId/competitors 响应须携带 hasGeo');
  });

  it('manual Ctrip competitor add keeps competitors out of my-hotel quota', () => {
    assert.equal(routeSource.includes("'/monitor/:hotelId/competitors/from-ctrip'"), true);
    assert.equal(routeSource.includes("role: 'competitor'"), true);
    assert.equal(routeSource.includes("role: { $ne: 'competitor' }"), true);
    assert.equal(routeSource.includes('deactivateUnusedCompetitorTargets'), true);
  });
});
