import assert from 'node:assert/strict';
const requiredExports=[
  ['@dinilmusick/gutts/auth',['createApplicationAuthClient','ApplicationAuthClient']],
  ['@ultrst-armada/kloks/auth',[
    'createApplicationAuthClient','createApplicationUniversalInitializationClient','DEFAULT_LUTH_URL']],
  ['@ultrst-armada/kloks/backend/auth',[
    'createCanonicalApplicationOAuthBff','createPortableApplicationOAuthBff']],
  ['@ultrst-armada/floks/auth',['LuthOidcGate','LuthAuthPage']],
];
for(const [specifier,names] of requiredExports){
  assert.ok(import.meta.resolve(specifier),
    'Unable to resolve package export: '+specifier);
  const namespace=await import(specifier);
  for(const name of names)assert.ok(name in namespace,
    'Missing secure BFF export '+name+' from '+specifier);
  if(specifier==='@ultrst-armada/kloks/auth')
    assert.ok(!('LuthAuthClient' in namespace),
      'Legacy browser bearer client must never return through Kloks 3');
}
process.stdout.write('Official Luth OAuth APP_URL-only package exports: PASS\n');
