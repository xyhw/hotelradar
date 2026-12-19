import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { adminFeatures, getAdminFeatureIds, getAdminRouteRecords } from '../src/admin/featureMap.js';

describe('admin feature map', () => {
  it('covers the required admin management modules for H5', () => {
    assert.deepEqual(getAdminFeatureIds(), [
      'users',
      'groups',
      'monitors',
      'plans',
      'credits',
      'scrape',
      'orders',
      'logs',
      'ai-settings',
      'robots',
      'settings',
    ]);
  });

  it('exposes one admin route record per feature', () => {
    const routes = getAdminRouteRecords();

    assert.equal(routes.length, adminFeatures.length);
    assert.ok(routes.every((route) => route.path.startsWith('/admin')));
    assert.deepEqual(
      routes.map((route) => route.meta?.featureId),
      getAdminFeatureIds()
    );
  });
});
