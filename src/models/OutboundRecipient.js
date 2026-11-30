const mongoose = require('mongoose');
const { v4: uuidv4 } = require('uuid');

/**
 * One template message to one participant: from an outbound send (broadcast),
 * a triggered notification, or a single API send. The unique dedup key makes
 * every message go out at most once even when jobs are retried.
 */
const outboundRecipientSchema = new mongoose.Schema(
  {
    _id: { type: String, default: uuidv4 },
    dedup_key: { type: String, required: true },
    organization: { type: String, ref: 'Organization', required: true },
    project: { type: String, ref: 'Project', default: null },
    agent: { type: String, ref: 'Agent', required: true },
    source: { type: String, enum: ['broadcast', 'trigger', 'api'], required: true },
    send: { type: String, ref: 'OutboundSend', default: null },
    run_id: { type: String, default: null },
    participant: { type: String, ref: 'Participant', default: null },
    conversation: { type: String, ref: 'Conversation', default: null },
    phone: { type: String, required: true },

    template: {
      template_id: String,
      name: String,
      language: String,
      category: String,
    },
    // Meta `components` array, resolved for this recipient
    components: { type: [mongoose.Schema.Types.Mixed], default: [] },
    // Values used to fill the template (for the results view)
    variables: { type: mongoose.Schema.Types.Mixed, default: {} },

    status: {
      type: String,
      enum: ['queued', 'sending', 'sent', 'delivered', 'read', 'failed', 'skipped', 'cancelled'],
      default: 'queued',
    },
    skip_reason: { type: String, default: null },
    message_id: { type: String, default: null }, // wamid
    error: {
      code: Number,
      title: String,
      message: String,
      details: String,
    },
    pricing: {
      billable: Boolean,
      category: String,
      pricing_model: String,
      type: String,
    },
    scheduled_for: { type: Date, default: null },
    sending_started_at: { type: Date, default: null },
    sent_at: { type: Date, default: null },
    delivered_at: { type: Date, default: null },
    read_at: { type: Date, default: null },
    failed_at: { type: Date, default: null },
    attempts: { type: Number, default: 0 },
  },
  { timestamps: { createdAt: 'created_at', updatedAt: 'updated_at' }, minimize: false }
);

outboundRecipientSchema.index({ dedup_key: 1 }, { unique: true });
outboundRecipientSchema.index({ send: 1, run_id: 1, status: 1 });
outboundRecipientSchema.index({ message_id: 1 }, { sparse: true });
outboundRecipientSchema.index({ agent: 1, sent_at: -1 });
outboundRecipientSchema.index({ participant: 1, created_at: -1 });

module.exports = mongoose.model('OutboundRecipient', outboundRecipientSchema);
