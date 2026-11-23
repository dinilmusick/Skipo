#!/usr/bin/env node
/**
 * Historical secret-propagation command (retired).
 * Applications configure APP_URL only; privileged database and provider
 * credentials are managed by the authoritative system backend, never copied
 * into application repositories.
 */
process.stderr.write(
  '[Skipo] Refusing legacy ecosystem database-secret propagation. ' +
  'Manage system credentials only in the canonical Luth/Kloks/SRKL authority.\n',
);
process.exitCode = 1;
