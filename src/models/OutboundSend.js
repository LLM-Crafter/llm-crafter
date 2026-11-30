const mongoose = require('mongoose');
const { v4: uuidv4 } = require('uuid');

/**
 * OutboundSend ("broadcast") — a template message sent to an audience of
 * participants: now, at a set time, or on a recurring schedule, within quiet
 * hours and throttled. See services/outbound.
 */
const outboundSendSchema = new mongoose.Schema(
  {
    _id: { type: String, default: uuidv4 },
    organization: { type: String, ref: 'Organization', required: true },
    project: { type: String, ref: 'Project', required: true },
    agent: { type: String, ref: 'Agent', required: true },
    name: { type: String, required: true, trim: true },

    template: {
      template_id: { type: String, ref: 'Template', required: true },
      name: String,
      language: String,
      category: String,
    },
    // Per-recipient parameters. Strings are templates over
    // { participant, variables, jit, consent } — e.g. "{{variables.points}}".
    variables: {
      header: { type: [mongoose.Schema.Types.Mixed], default: [] },
      body: { type: [mongoose.Schema.Types.Mixed], default: [] },
      // [{ index: 0, sub_type: 'url' | 'quick_reply', parameters: ['...'] }]
      buttons: { type: [mongoose.Schema.Types.Mixed], default: [] },
    },
    // Audience filter (see services/outbound/audience.js). Opted-out participants
    // are always excluded; MARKETING templates also require marketing consent.
    audience: { type: mongoose.Schema.Types.Mixed, default: {} },
    // Fetch per-recipient values just in time through a connector action
    jit: {
      connector_id: { type: String, default: null },
      action: { type: String, default: null },
      mode: { type: String, enum: ['single', 'bulk'], default: 'single' },
      // Inputs (templates over the recipient view); for bulk, the input that gets the phone list
      inputs: { type: mongoose.Schema.Types.Mixed, default: {} },
      bulk_input: { type: String, default: 'phones' },
      // Bulk reply: JSONPath to the array of results and the field holding the phone
      bulk_results_path: { type: String, default: '$.results' },
      bulk_phone_field: { type: String, default: 'phone' },
      batch_size: { type: Number, default: 100, min: 1, max: 1000 },
      // What to do when the fetch fails for a recipient
      on_error: { type: String, enum: ['skip', 'send_without'], default: 'skip' },
    },
    schedule: {
      type: { type: String, enum: ['now', 'at', 'recurring'], default: 'now' },
      at: { type: Date, default: null },
      // recurring: { frequency: 'daily'|'weekly'|'monthly', time: 'HH:MM', weekdays: [1..7], day_of_month }
      recurrence: { type: mongoose.Schema.Types.Mixed, default: null },
      timezone: { type: String, default: 'UTC' },
      end_at: { type: Date, default: null },
    },
    quiet_hours: {
      enabled: { type: Boolean, default: false },
      // Allowed sending window, local time
      start: { type: String, default: '09:00' },
      end: { type: String, default: '21:00' },
      timezone: { type: String, default: 'UTC' },
      // ISO weekdays allowed (1 = Monday … 7 = Sunday); empty = every day
      days: { type: [Number], default: [] },
    },
    throttle: {
      per_second: { type: Number, default: null, min: 0.1, max: 1000 },
      per_minute: { type: Number, default: null, min: 1, max: 60000 },
    },
    status: {
      type: String,
      enum: ['draft', 'scheduled', 'running', 'paused', 'completed', 'cancelled', 'failed'],
      default: 'draft',
    },
    current_run: { type: String, default: null },
    next_run_at: { type: Date, default: null },
    last_run_at: { type: Date, default: null },
    runs: [
      {
        _id: false,
        run_id: String,
        started_at: Date,
        completed_at: Date,
        status: String,
        targeted: Number,
      },
    ],
    stats: {
      targeted: { type: Number, default: 0 },
      queued: { type: Number, default: 0 },
      sent: { type: Number, default: 0 },
      delivered: { type: Number, default: 0 },
      read: { type: Number, default: 0 },
      failed: { type: Number, default: 0 },
      skipped: { type: Number, default: 0 },
      opt_outs: { type: Number, default: 0 },
    },
    last_error: { type: String, default: null },
    created_by: { type: String, default: null },
  },
  { timestamps: { createdAt: 'created_at', updatedAt: 'updated_at' }, minimize: false }
);

outboundSendSchema.index({ organization: 1, project: 1, agent: 1, created_at: -1 });
outboundSendSchema.index({ status: 1, next_run_at: 1 });

module.exports = mongoose.model('OutboundSend', outboundSendSchema);
