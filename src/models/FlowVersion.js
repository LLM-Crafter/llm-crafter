const mongoose = require('mongoose');
const { v4: uuidv4 } = require('uuid');

/**
 * One immutable version of a flow definition. Created as a draft, validated,
 * then published (Flow.published_version points at it). Never edited after
 * creation — a change is a new version.
 */
const flowVersionSchema = new mongoose.Schema(
  {
    _id: { type: String, default: uuidv4 },
    flow: { type: String, ref: 'Flow', required: true },
    organization: { type: String, ref: 'Organization', required: true },
    project: { type: String, ref: 'Project', required: true },
    version: { type: Number, required: true },
    definition: { type: mongoose.Schema.Types.Mixed, required: true },
    // Result of the validator when the version was created
    validation: {
      valid: { type: Boolean, default: false },
      errors: { type: [mongoose.Schema.Types.Mixed], default: [] },
      warnings: { type: [mongoose.Schema.Types.Mixed], default: [] },
    },
    notes: { type: String, default: '' },
    created_by: { type: String, default: null }, // API key or user ID
  },
  { timestamps: { createdAt: 'created_at', updatedAt: 'updated_at' }, minimize: false }
);

flowVersionSchema.index({ flow: 1, version: 1 }, { unique: true });

module.exports = mongoose.model('FlowVersion', flowVersionSchema);
