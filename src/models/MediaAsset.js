const mongoose = require('mongoose');
const { v4: uuidv4 } = require('uuid');

/**
 * MediaAsset — one stored media file received on a channel.
 *
 * Stored in the organization's S3 bucket when configured, otherwise in MongoDB
 * GridFS (bucket `crafter_media`), so media is never lost. The provider media ID
 * (e.g. Meta's) is always kept as well. Conversation messages reference assets by
 * `channel_info.media[].file_id`.
 */
const mediaAssetSchema = new mongoose.Schema(
  {
    _id: { type: String, default: uuidv4 },
    organization: { type: String, ref: 'Organization', required: true },
    project: { type: String, ref: 'Project', default: null },
    agent: { type: String, ref: 'Agent', required: true },
    conversation: { type: String, ref: 'Conversation', default: null },
    participant: { type: String, ref: 'Participant', default: null },
    channel: { type: String, default: null },

    storage: { type: String, enum: ['s3', 'gridfs', 'none'], required: true },
    // S3 object key, or GridFS file ObjectId (hex)
    key: { type: String, default: null },
    type: { type: String, default: null }, // image | video | document | audio
    mime_type: { type: String, default: null },
    size: { type: Number, default: null },
    filename: { type: String, default: null },
    sha256: { type: String, default: null },

    // Provider reference (Meta media ID / provider URL) — fetchable on demand while it lives
    provider: { type: String, default: null },
    provider_media_id: { type: String, default: null },

    // Set after an api_call delivered the file
    forwarded_at: { type: Date, default: null },
    forwarded_to: { type: String, default: null }, // connector:action
    // When the file must be deleted (retention or delete-after-forward)
    delete_after: { type: Date, default: null },
    deleted_at: { type: Date, default: null },
    deletion_reason: { type: String, default: null },
  },
  { timestamps: { createdAt: 'created_at', updatedAt: 'updated_at' } }
);

mediaAssetSchema.index({ delete_after: 1, deleted_at: 1 });
mediaAssetSchema.index({ conversation: 1 });
mediaAssetSchema.index({ organization: 1, participant: 1 });

module.exports = mongoose.model('MediaAsset', mediaAssetSchema);
