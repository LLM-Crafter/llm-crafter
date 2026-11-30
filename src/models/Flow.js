const mongoose = require('mongoose');
const { v4: uuidv4 } = require('uuid');

/**
 * Flow — a deterministic conversation flow (see docs/flow-schema.md).
 *
 * The definition itself lives in immutable FlowVersion documents. A flow points
 * at the version that is live (`published_version`); conversations snapshot the
 * version they start on, so publishing or rolling back never changes a running
 * conversation.
 */
const flowSchema = new mongoose.Schema(
  {
    _id: { type: String, default: uuidv4 },
    organization: { type: String, ref: 'Organization', required: true },
    project: { type: String, ref: 'Project', required: true },
    name: { type: String, required: true, trim: true },
    description: { type: String, default: '', trim: true },
    // Highest version number created so far
    latest_version: { type: Number, default: 0 },
    // Version conversations start on; null until first publish
    published_version: { type: Number, default: null },
    published_at: { type: Date, default: null },
    // Previously published versions, newest first (for rollback)
    publish_history: [
      {
        _id: false,
        version: Number,
        published_at: Date,
        published_by: String,
      },
    ],
    archived: { type: Boolean, default: false },
  },
  { timestamps: { createdAt: 'created_at', updatedAt: 'updated_at' } }
);

flowSchema.index({ organization: 1, project: 1, name: 1 }, { unique: true });

module.exports = mongoose.model('Flow', flowSchema);
