const mongoose = require('mongoose');

/**
 * Delivery status and Meta pricing of one outgoing message, keyed by the
 * platform message ID (`whatsapp:<wamid>`). Filled from status webhooks
 * (sent / delivered / read / failed) and used for statistics and cost estimates.
 */
const messageDeliverySchema = new mongoose.Schema(
  {
    _id: { type: String }, // `${channel}:${message_id}`
    channel: { type: String, default: 'whatsapp' },
    message_id: { type: String, required: true },
    organization: { type: String, ref: 'Organization', default: null },
    project: { type: String, ref: 'Project', default: null },
    agent: { type: String, ref: 'Agent', required: true },
    conversation: { type: String, ref: 'Conversation', default: null },
    participant: { type: String, ref: 'Participant', default: null },
    outbound_send: { type: String, ref: 'OutboundSend', default: null },
    outbound_recipient: { type: String, ref: 'OutboundRecipient', default: null },
    // flow outbox item ID, or recipient ID, echoed back by Meta as biz_opaque_callback_data
    callback_ref: { type: String, default: null },
    recipient: { type: String, default: null },
    kind: { type: String, enum: ['template', 'session', 'flow', 'unknown'], default: 'unknown' },
    template: { name: String, language: String, category: String },

    status: { type: String, enum: ['accepted', 'sent', 'delivered', 'read', 'failed'], default: 'accepted' },
    accepted_at: { type: Date, default: null },
    sent_at: { type: Date, default: null },
    delivered_at: { type: Date, default: null },
    read_at: { type: Date, default: null },
    failed_at: { type: Date, default: null },
    errors: { type: [mongoose.Schema.Types.Mixed], default: [] },
    pricing: {
      billable: { type: Boolean, default: null },
      category: { type: String, default: null }, // marketing | utility | authentication | service | referral_conversion
      pricing_model: { type: String, default: null }, // CBP | PMP
      type: { type: String, default: null }, // regular | free_customer_service | free_entry_point
    },
    meta_conversation: {
      id: String,
      origin_type: String,
      expiration_timestamp: Date,
    },
    // Recipient country calling code, for cost estimates
    country_code: { type: String, default: null },
  },
  { timestamps: { createdAt: 'created_at', updatedAt: 'updated_at' } }
);

messageDeliverySchema.index({ agent: 1, created_at: -1 });
messageDeliverySchema.index({ organization: 1, sent_at: -1 });
messageDeliverySchema.index({ outbound_send: 1, status: 1 });
messageDeliverySchema.index({ callback_ref: 1 }, { sparse: true });

module.exports = mongoose.model('MessageDelivery', messageDeliverySchema);
