import assert from 'node:assert/strict';
import { test } from 'node:test';
import { explainNpmError, privatePackages } from './npmrc-check.mjs';

test('privatePackages reads the @digitalvirgo imports of a deno.json with their range', () => {
  const json = JSON.stringify({
    imports: {
      '@digitalvirgo/su-bolt-core': 'npm:@digitalvirgo/su-bolt-core@^3.8.0',
      '@digitalvirgo/atom-api': 'npm:@digitalvirgo/atom-api',
      '@digitalvirgo/dvlive-api': '../_shared/dvlive-sdk/index.ts',
      'supabase': 'npm:@supabase/supabase-js@2',
    },
  });
  assert.deepEqual(privatePackages(json), [
    { name: '@digitalvirgo/su-bolt-core', range: '^3.8.0' },
    { name: '@digitalvirgo/atom-api', range: 'latest' },
  ]);
  assert.deepEqual(privatePackages('{}'), []);
});

test('explainNpmError tells an expired token from a package without access', () => {
  assert.match(explainNpmError('npm error code E401\nnpm error 401 Unauthorized'), /token rejected/);
  assert.match(explainNpmError('npm error code E404\nnpm error 404 Not Found - GET .../@digitalvirgo%2fx'), /not visible/);
  assert.match(explainNpmError('npm error code E403'), /permission/);
  assert.match(explainNpmError('npm error code ETARGET'), /no published version/);
  assert.equal(explainNpmError('npm error code ECONNRESET'), null);
});
