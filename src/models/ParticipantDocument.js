const mongoose = require('mongoose');
const { v4: uuidv4 } = require('uuid');

/**
 * A document (photo, PDF certificate…) a participant submitted through a
 * flow's collect_media step and that an api_call forwarded to an outside system.
 *
 * `external_ref` is the outside system's ID for it (mapped from the api_call
 * reply), so the connector trigger endpoint can later report "validated" /
 * "rejected" for it.
 */
const participantDocumentSchema = new mongoose.Schema(
  {
    _id: { type: String, default: uuidv4 },
    organization: { type: String, ref: 'Organization', required: true },
    project: { type: String, ref: 'Project', required: true },
    agent: { type: String, ref: 'Agent', required: true },
    participant: { type: String, ref: 'Participant', required: true },
    conversation: { type: String, ref: 'Conversation', default: null },
    flow: { type: String, ref: 'Flow', default: null },
    flow_version: { type: Number, default: null },
    node_id: { type: String, default: null },

    media: { type: String, ref: 'MediaAsset', default: null },
    media_type: { type: String, default: null }, // image | document
    mime_type: { type: String, default: null },
    filename: { type: String, default: null },

    external_ref: { type: String, default: null },
    status: {
      type: String,
      enum: ['submitted', 'pending', 'validated', 'rejected', 'failed'],
      default: 'submitted',
    },
    reason: { type: String, default: null },
    // Last reply mapped from the outside system (status details, amounts…)
    data: { type: mongoose.Schema.Types.Mixed, default: {} },

    submitted_at: { type: Date, default: Date.now },
    status_changed_at: { type: Date, default: null },
  },
  { timestamps: { createdAt: 'created_at', updatedAt: 'updated_at' }, minimize: false }
);

participantDocumentSchema.index({ participant: 1, submitted_at: -1 });
participantDocumentSchema.index({ agent: 1, external_ref: 1 });
participantDocumentSchema.index({ organization: 1, status: 1 });

module.exports = mongoose.model('ParticipantDocument', participantDocumentSchema);
