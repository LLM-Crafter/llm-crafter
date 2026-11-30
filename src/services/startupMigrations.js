'use strict';

/**
 * Idempotent data migrations, run at startup once the database is connected
 * (app.js). Each step is safe to run on every start and from several instances
 * at once; a failing step is logged and doesn't stop the others or the app.
 */

const mongoose = require('mongoose');
const { encryptPlaintextToolSecrets } = require('./toolSecretsMigration');

/**
 * Participants used to be unique per { campaign_key, phone }, shared across
 * organizations. The identity is now { organization, project, campaign_key, phone }
 * (models/Participant.js); the old unique index would still reject the same phone
 * and campaign key in two tenants, so it's dropped.
 */
async function dropLegacyParticipantIndex() {
  const collection = mongoose.connection.collection('participants');
  let indexes;
  try {
    indexes = await collection.indexes();
  } catch (error) {
    if (error.codeName === 'NamespaceNotFound' || error.code === 26) {return false;} // no collection yet
    throw error;
  }
  const legacy = indexes.find(i => i.unique && JSON.stringify(i.key) === JSON.stringify({ campaign_key: 1, phone: 1 }));
  if (!legacy) {return false;}
  try {
    await collection.dropIndex(legacy.name);
  } catch (error) {
    if (error.codeName !== 'IndexNotFound' && error.code !== 27) {throw error;} // another instance dropped it
  }
  return true;
}

/**
 * Templates are unique per { agent, name, language } (models/Template.js). Some
 * databases still carry a unique { project, name, language } index from an early
 * template schema; templates have no `project` field, so it made every name +
 * language unique across the whole database (a second agent couldn't have
 * "points_reminder", and template sync failed with E11000). Dropped with its
 * non-unique { project } companion.
 */
async function dropLegacyTemplateIndexes() {
  const collection = mongoose.connection.collection('templates');
  let indexes;
  try {
    indexes = await collection.indexes();
  } catch (error) {
    if (error.codeName === 'NamespaceNotFound' || error.code === 26) {
      return [];
    }
    throw error;
  }
  const legacyKeys = [
    JSON.stringify({ project: 1, name: 1, language: 1 }),
    JSON.stringify({ project: 1 })
  ];
  const dropped = [];
  for (const index of indexes.filter(i => legacyKeys.includes(JSON.stringify(i.key)))) {
    try {
      await collection.dropIndex(index.name);
      dropped.push(index.name);
    } catch (error) {
      if (error.codeName !== 'IndexNotFound' && error.code !== 27) {
        throw error;
      }
    }
  }
  return dropped;
}

const STEPS = [
  {
    name: 'templates: drop the legacy { project, name, language } indexes',
    run: async () => {
      const dropped = await dropLegacyTemplateIndexes();
      if (dropped.length) {
        console.log(`🧹 Dropped legacy templates index(es): ${dropped.join(', ')}`);
      }
    }
  },
  {
    name: 'participants: drop the cross-tenant { campaign_key, phone } index',
    run: async () => {
      if (await dropLegacyParticipantIndex()) {console.log('🧹 Dropped the legacy participants { campaign_key, phone } index');}
    }
  },
  {
    name: 'agents: encrypt plaintext api_caller secrets',
    run: async () => {
      const { migrated } = await encryptPlaintextToolSecrets();
      if (migrated > 0) {console.log(`🔐 Encrypted plaintext api_caller secrets of ${migrated} agent(s)`);}
    }
  }
];

async function runStartupMigrations() {
  for (const step of STEPS) {
    try {
      await step.run();
    } catch (error) {
      console.error(`Startup migration failed (${step.name}):`, error.message);
    }
  }
}

module.exports = { runStartupMigrations, dropLegacyParticipantIndex, dropLegacyTemplateIndexes };
