import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { buildLoginRedirectPath, normalizeRelativeRedirect } from '../../shared/loginRedirect.mjs';

describe('login redirect helpers', () => {
  it('normalizes invalid or login-bound redirects to root', () => {
    assert.equal(normalizeRelativeRedirect('', '/'), '/');
    assert.equal(normalizeRelativeRedirect('https://example.com', '/'), '/');
    assert.equal(normalizeRelativeRedirect('/login?redirect=%2Falerts', '/'), '/');
  });

  it('builds a login redirect url for protected pages', () => {
    assert.equal(
      buildLoginRedirectPath('/alerts?tab=pending'),
      '/login?redirect=%2Falerts%3Ftab%3Dpending'
    );
    assert.equal(buildLoginRedirectPath('/login'), '/login');
  });

  it('preserves the competitor and main-hotel deep link through login', () => {
    const target = '/circle/competitor/C?h=B%20%2F%202';
    const login = new URL(buildLoginRedirectPath(target), 'https://example.test');
    assert.equal(normalizeRelativeRedirect(login.searchParams.get('redirect')), target);
  });
});
