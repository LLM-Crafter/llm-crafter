const mongoose = require('mongoose');
const { v4: uuidv4 } = require('uuid');

/**
 * A webhook endpoint that receives platform events (see services/eventService.js).
 * Deliveries are signed with `secret` (X-Crafter-Timestamp / X-Crafter-Signature).
 */
const webhookSubscriptionSchema = new mongoose.Schema(
  {
    _id: { type: String, default: uuidv4 },
    organization: { type: String, ref: 'Organization', required: true },
    // null = every project of the org
    project: { type: String, ref: 'Project', default: null },
    name: { type: String, default: '', trim: true },
    url: { type: String, required: true, trim: true },
    // Event types, or ['*'] for all. Prefix wildcards like 'outbound.*' are allowed.
    event_types: { type: [String], default: ['*'] },
    // Limit to some agents (empty = all)
    agents: { type: [String], default: [] },
    secret: { type: String, required: true }, // encrypted
    active: { type: Boolean, default: true },
    stats: {
      delivered: { type: Number, default: 0 },
      failed: { type: Number, default: 0 },
      last_delivery_at: { type: Date, default: null },
      last_failure_at: { type: Date, default: null },
      last_error: { type: String, default: null },
      consecutive_failures: { type: Number, default: 0 },
    },
  },
  {
    timestamps: { createdAt: 'created_at', updatedAt: 'updated_at' },
    toJSON: {
      transform(doc, ret) {
        ret.id = ret._id;
        ret.has_secret = Boolean(ret.secret);
        delete ret.secret;
        delete ret.__v;
        return ret;
      },
    },
  }
);

webhookSubscriptionSchema.index({ organization: 1, active: 1 });

module.exports = mongoose.model('WebhookSubscription', webhookSubscriptionSchema);
