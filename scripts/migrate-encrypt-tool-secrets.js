#!/usr/bin/env node
/**
 * Encrypts api_caller secrets that were stored in plaintext before encryption
 * was added. The app already does this at startup; this script is for running
 * it by hand (e.g. to check first with --dry-run).
 *
 *   node scripts/migrate-encrypt-tool-secrets.js            # migrate
 *   node scripts/migrate-encrypt-tool-secrets.js --dry-run  # report only
 *
 * Safe to run more than once. Needs MONGODB_URI and ENCRYPTION_KEY (the same key the app uses).
 */
'use strict';

require('dotenv').config();
const mongoose = require('mongoose');
const { encryptPlaintextToolSecrets } = require('../src/services/toolSecretsMigration');

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  const uri = process.env.MONGODB_URI || process.env.MONGO_URI;
  if (!uri) throw new Error('MONGODB_URI is required');
  await mongoose.connect(uri);
  const { scanned, migrated } = await encryptPlaintextToolSecrets({ dryRun });
  console.log(`Scanned ${scanned} agent(s) with api_caller; ${dryRun ? 'would migrate' : 'migrated'} ${migrated}.`);
  await mongoose.disconnect();
}

main().catch(err => {
  console.error('Migration failed:', err.message);
  process.exit(1);
});
