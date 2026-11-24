import assert from 'node:assert/strict';

const required = [
  ['@dinilmusick/gutts/auth', ['createApplicationAuthClient']],
  ['@ultrst-armada/kloks/auth', ['createApplicationAuthClient', 'DEFAULT_LUTH_URL']],
  ['@ultrst-armada/kloks/backend/auth', ['createCanonicalApplicationOAuthBff', 'verifyLuthOAuthAccessToken']],
  ['@ultrst-armada/floks/auth', ['LuthOidcGate', 'AuthLoadingScreen', 'AuthPage']],
];
for (const [specifier, names] of required) {
  assert.ok(import.meta.resolve(specifier), 'Unable to resolve '+specifier);
  const namespace = await import(specifier);
  for (const name of names) assert.ok(name in namespace, 'Missing '+name+' from '+specifier);
  console.log('Canonical opaque-cookie OAuth exports verified: '+specifier);
}
