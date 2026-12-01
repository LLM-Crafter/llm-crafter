const mongoose = require('mongoose');
const { v4: uuidv4 } = require('uuid');

/**
 * Event store. Every campaign-relevant fact (message in/out, flow steps,
 * consent, API calls, opt-outs, deliveries…) is written here once, then
 * delivered to webhook subscriptions and aggregated for statistics.
 *
 * `dedup_key` makes emitting idempotent: a retried job that emits the same
 * event again is a no-op.
 */
const eventSchema = new mongoose.Schema(
  {
    _id: { type: String, default: () => `evt_${uuidv4().replace(/-/g, '')}` },
    type: { type: String, required: true },
    organization: { type: String, ref: 'Organization', required: true },
    project: { type: String, ref: 'Project', default: null },
    agent: { type: String, ref: 'Agent', default: null },
    flow: { type: String, ref: 'Flow', default: null },
    flow_version: { type: Number, default: null },
    participant: { type: String, ref: 'Participant', default: null },
    conversation: { type: String, ref: 'Conversation', default: null },
    outbound_send: { type: String, ref: 'OutboundSend', default: null },
    data: { type: mongoose.Schema.Types.Mixed, default: {} },
    occurred_at: { type: Date, default: Date.now },
    dedup_key: { type: String, default: null },
  },
  { timestamps: { createdAt: 'created_at', updatedAt: false }, minimize: false }
);

eventSchema.index(
  { organization: 1, dedup_key: 1 },
  { unique: true, partialFilterExpression: { dedup_key: { $type: 'string' } } }
);
eventSchema.index({ organization: 1, type: 1, occurred_at: -1 });
eventSchema.index({ flow: 1, type: 1, occurred_at: -1 });
eventSchema.index({ participant: 1, occurred_at: 1 });
eventSchema.index({ outbound_send: 1, type: 1 });
eventSchema.index({ agent: 1, type: 1, occurred_at: -1 });

module.exports = mongoose.model('Event', eventSchema);
