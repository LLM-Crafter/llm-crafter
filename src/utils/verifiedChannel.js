'use strict';

/**
 * Marker the channel orchestrator puts on the dynamic context of turns it delivers
 * from a verified channel webhook: `dynamicContext[VERIFIED_CHANNEL] = 'whatsapp'`.
 *
 * It is a Symbol on purpose: the web widget and API chat endpoints pass the
 * client's JSON `dynamicContext` through, and JSON can't produce Symbol keys, so a
 * client can't pretend a turn came from a WhatsApp sender. Symbols are also skipped
 * when the context is saved to MongoDB.
 */
const VERIFIED_CHANNEL = Symbol('crafter.verifiedChannel');

module.exports = { VERIFIED_CHANNEL };
