const mongoose = require('mongoose');
const { v4: uuidv4 } = require('uuid');

/**
 * Participant — one person (phone number) taking part in a campaign.
 *
 * Keyed by organization + project + campaign + phone number (E.164), so state
 * outlives single conversations (WhatsApp conversations end after 24 h, the
 * participant's consent, opt-out and points don't) and never leaks between
 * tenants that happen to use the same campaign key. `campaign_key` is the agent's
 * flow_config.campaign_key, or the agent ID when none is set.
 *
 * The phone is only ever the WhatsApp sender verified by the channel webhook,
 * never a value the client sends (see flowRuntime.participantPhone).
 *
 * Variables are free-form (points, goal, status counts…) and can be written by
 * flows, connector actions and the connector trigger endpoint.
 */
const participantSchema = new mongoose.Schema(
  {
    _id: { type: String, default: uuidv4 },
    organization: { type: String, ref: 'Organization', required: true },
    project: { type: String, ref: 'Project', required: true },
    // The agent the participant last talked to (a campaign can span several agents)
    agent: { type: String, ref: 'Agent', required: true },
    campaign_key: { type: String, required: true },
    // E.164, e.g. "+447700900123"
    phone: { type: String, required: true, trim: true },
    // Channel user identifier (WhatsApp wa_id: digits without "+")
    user_identifier: { type: String, default: null },
    profile_name: { type: String, default: null },
    locale: { type: String, default: null },

    first_contact_at: { type: Date, default: null },
    last_contact_at: { type: Date, default: null },
    // Last inbound message (opens Meta's 24 h customer service window)
    last_inbound_at: { type: Date, default: null },

    consent: {
      terms_version: { type: String, default: null },
      terms_accepted_at: { type: Date, default: null },
      // Where consent was recorded: 'flow', 'api', 'connector'
      terms_source: { type: String, default: null },
      // Marketing consent (marketing templates only go to participants with true).
      // marketing_at is null until a choice was recorded (unknown).
      marketing: { type: Boolean, default: false },
      marketing_at: { type: Date, default: null },
      // 'flow:<flow_id>:<node_id>', 'connector:<flow_id>:<node_id>', 'api', 'opt_out'
      marketing_source: { type: String, default: null },
      // Version of the text the participant agreed to (consent_gate marketing_notice_version,
      // or the terms version for a combined gate)
      marketing_version: { type: String, default: null },
      // consent_gate marketing mode that recorded it: combined | optional (null otherwise)
      marketing_mode: { type: String, default: null },
      // Last time a consent_gate offered marketing (for ask_again_after_days)
      marketing_asked_at: { type: Date, default: null },
    },

    opt_out: {
      status: { type: Boolean, default: false },
      at: { type: Date, default: null },
      // The keyword or payload that triggered it, or 'api'
      source: { type: String, default: null },
      channel_mode: { type: String, default: null }, // flow | agent | human
    },

    variables: { type: mongoose.Schema.Types.Mixed, default: {} },

    // Last conversation, for quick navigation in the participant view
    last_conversation: { type: String, ref: 'Conversation', default: null },

    // Counters kept in step with ParticipantDocument (for audience filters)
    document_counts: {
      total: { type: Number, default: 0 },
      validated: { type: Number, default: 0 },
      pending: { type: Number, default: 0 },
      rejected: { type: Number, default: 0 },
    },

    deleted_at: { type: Date, default: null },
  },
  {
    timestamps: { createdAt: 'created_at', updatedAt: 'updated_at' },
    minimize: false,
  }
);

// Identity: tenant + campaign + phone (see participantService.identityFilter).
// Replaces the old { campaign_key, phone } index, dropped at startup (services/startupMigrations.js).
participantSchema.index({ organization: 1, project: 1, campaign_key: 1, phone: 1 }, { unique: true });
participantSchema.index({ organization: 1, project: 1, agent: 1 });
participantSchema.index({ organization: 1, phone: 1 });
participantSchema.index({ agent: 1, 'opt_out.status': 1, 'consent.marketing': 1 });
participantSchema.index({ agent: 1, last_contact_at: -1 });

module.exports = mongoose.model('Participant', participantSchema);
