'use strict';

/**
 * Encrypts api_caller secrets that were stored in plaintext in
 * agent.tools[].parameters before encryption was added (utils/toolSecrets.js).
 *
 * Runs automatically at startup (services/startupMigrations.js) and can also be run by hand with
 * `npm run migrate:encrypt-tool-secrets [-- --dry-run]`.
 *
 * - Idempotent: values that are already encrypted are skipped, so once everything
 *   is migrated a run only reads the agents that use api_caller and changes nothing.
 * - Safe with several instances and concurrent edits: each agent is only updated
 *   if its tools are still exactly what was read, so a save made in between wins.
 * - Until an agent is migrated its plaintext secrets keep working (decryptAuth only
 *   decrypts values that are encrypted).
 */

const mongoose = require('mongoose');
const { encryptToolParameters, hasPlaintextSecrets, TOOLS_WITH_AUTH } = require('../utils/toolSecrets');

/**
 * @param {Object} [opts]
 * @param {boolean} [opts.dryRun] - report only
 * @param {Function} [opts.log] - logger (default console.log)
 * @returns {Promise<{ scanned: number, migrated: number }>}
 */
async function encryptPlaintextToolSecrets({ dryRun = false, log = console.log } = {}) {
  // Raw collection access: no pre-save hooks, no validation of unrelated fields
  const agents = mongoose.connection.collection('agents');
  const cursor = agents.find({ 'tools.name': { $in: [...TOOLS_WITH_AUTH] } }, { projection: { tools: 1, name: 1 } });

  let scanned = 0;
  let migrated = 0;
  for await (const agent of cursor) {
    scanned++;
    let changed = false;
    const tools = (agent.tools || []).map(tool => {
      if (!TOOLS_WITH_AUTH.has(tool.name) || !hasPlaintextSecrets(tool.parameters)) {return tool;}
      changed = true;
      return { ...tool, parameters: encryptToolParameters(tool.parameters).parameters };
    });
    if (!changed) {continue;}
    if (dryRun) {
      migrated++;
      log(`[dry-run] would encrypt api_caller secrets of agent ${agent._id} (${agent.name})`);
      continue;
    }
    const result = await agents.updateOne({ _id: agent._id, tools: agent.tools }, { $set: { tools } });
    if (result.modifiedCount > 0) {
      migrated++;
      log(`Encrypted api_caller secrets of agent ${agent._id} (${agent.name})`);
    }
  }
  return { scanned, migrated };
}

module.exports = { encryptPlaintextToolSecrets };
