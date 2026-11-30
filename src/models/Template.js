const mongoose = require('mongoose');
const { v4: uuidv4 } = require('uuid');

const templateComponentSchema = new mongoose.Schema(
  {
    type: {
      type: String,
      enum: ['HEADER', 'BODY', 'FOOTER', 'BUTTONS'],
      required: true,
    },
    // For HEADER: TEXT, IMAGE, VIDEO, DOCUMENT
    format: {
      type: String,
      enum: ['TEXT', 'IMAGE', 'VIDEO', 'DOCUMENT'],
    },
    text: String, // Template text with {{1}}, {{2}} placeholders
    // Sample values Meta requires for review, e.g. { body_text: [['Ana', '7']] },
    // { header_text: ['Ana'] }, { header_handle: ['<upload handle>'] }
    example: { type: mongoose.Schema.Types.Mixed, default: undefined },
    // Button definitions (for BUTTONS component)
    buttons: [
      {
        _id: false,
        type: {
          type: String,
          enum: ['QUICK_REPLY', 'URL', 'PHONE_NUMBER', 'COPY_CODE', 'OTP', 'FLOW', 'CATALOG', 'MPM', 'VOICE_CALL'],
        },
        text: String,
        url: String, // may contain {{1}} (dynamic suffix)
        phone_number: String,
        // Example for a dynamic URL, e.g. ['https://example.com/r/abc']
        example: { type: [String], default: undefined },
        // Crafter-side stable ID of a QUICK_REPLY button: sent as the button payload
        // when the template goes out and matched (instead of the title) when the
        // participant taps it, e.g. 'opt_out' or 'menu'.
        payload: String,
      },
    ],
  },
  { _id: false }
);

const templateSchema = new mongoose.Schema(
  {
    _id: {
      type: String,
      default: uuidv4,
    },
    agent: {
      type: String,
      ref: 'Agent',
      required: true,
    },
    organization: {
      type: String,
      ref: 'Organization',
      required: true,
    },
    // The template name as registered with Meta
    name: {
      type: String,
      required: true,
      trim: true,
    },
    // ISO 639-1 language code (e.g. "en", "pt_BR", "es")
    language: {
      type: String,
      required: true,
      trim: true,
    },
    // Meta template category
    category: {
      type: String,
      enum: ['UTILITY', 'MARKETING', 'AUTHENTICATION'],
      default: 'UTILITY',
    },
    // Template components (header, body, footer, buttons)
    components: [templateComponentSchema],
    // Channel this template is for
    channel: {
      type: String,
      enum: ['whatsapp'],
      default: 'whatsapp',
    },
    // Human-readable label for the UI
    label: {
      type: String,
      trim: true,
    },
    // Meta approval status — synced from Meta after submission
    status: {
      type: String,
      enum: ['PENDING', 'APPROVED', 'REJECTED', 'PAUSED', 'DISABLED', 'IN_APPEAL', 'PENDING_DELETION', 'DELETED', 'LIMIT_EXCEEDED', 'ARCHIVED'],
      default: 'PENDING',
    },
    // Why Meta rejected / paused / disabled it (status webhooks or sync)
    status_reason: { type: String, default: null },
    status_updated_at: { type: Date, default: null },
    // Category before Meta changed it (template_category_update)
    previous_category: { type: String, default: null },
    quality_score: { type: String, default: null }, // GREEN | YELLOW | RED | UNKNOWN
    // WABA the template belongs to (status webhooks are routed by it)
    waba_id: { type: String, default: null },
    // Created in Crafter, or imported by sync because it only existed at Meta
    source: { type: String, enum: ['crafter', 'meta_import'], default: 'crafter' },
    // Meta-assigned template ID (returned after creation)
    meta_template_id: {
      type: String,
      default: null,
    },
  },
  {
    timestamps: { createdAt: 'created_at', updatedAt: 'updated_at' },
    toJSON: { virtuals: true },
    toObject: { virtuals: true },
  }
);

// Unique per agent + name + language
templateSchema.index(
  { agent: 1, name: 1, language: 1 },
  { unique: true }
);
templateSchema.index({ agent: 1 });
templateSchema.index({ organization: 1 });
templateSchema.index({ waba_id: 1, meta_template_id: 1 });

module.exports = mongoose.model('Template', templateSchema);
