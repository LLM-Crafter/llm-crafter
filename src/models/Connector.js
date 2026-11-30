const mongoose = require('mongoose');
const { v4: uuidv4 } = require('uuid');

/**
 * Connector — a reusable definition of an outside API (per org/project):
 * base URL, an auth method and named actions. Flows call actions from
 * `api_call` nodes and expose allowed ones to `ai_turn` nodes as tools.
 * See services/connectors and docs/flow-schema.md#connectors.
 *
 * Secrets (`auth.key_value`, `auth.token`, `auth.password`, `auth.client_secret`,
 * `auth.private_key`, `auth.secret`, `inbound.secret`) are encrypted on save and
 * never returned by the API.
 */

const actionSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true, match: /^[a-zA-Z0-9_.-]{1,64}$/ },
    description: { type: String, default: '' },
    method: { type: String, enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'], default: 'GET' },
    // Relative to base_url; {param} placeholders are filled from inputs (URL-encoded)
    path: { type: String, required: true },
    // Values may use {{input}} templates
    query: { type: mongoose.Schema.Types.Mixed, default: {} },
    headers: { type: mongoose.Schema.Types.Mixed, default: {} },
    // JSON template ({{input}} placeholders); for multipart, the non-file fields
    body: { type: mongoose.Schema.Types.Mixed, default: null },
    body_type: { type: String, enum: ['none', 'json', 'form', 'multipart', 'raw'], default: 'json' },
    // Send a stored media file: multipart field, or the whole body when body_type is 'raw'
    file: {
      input: { type: String, default: null }, // name of the input that holds the media ID
      field_name: { type: String, default: 'file' },
      filename: { type: String, default: null }, // template; defaults to the stored filename
    },
    inputs: [
      {
        _id: false,
        name: { type: String, required: true },
        type: { type: String, enum: ['string', 'number', 'boolean', 'object', 'media'], default: 'string' },
        required: { type: Boolean, default: false },
        description: { type: String, default: '' },
      },
    ],
    // { variable: '$.json.path' } — applied to the JSON reply
    response_mapping: { type: mongoose.Schema.Types.Mixed, default: {} },
    // HTTP statuses that count as success (default 2xx)
    success_statuses: { type: [Number], default: undefined },
    // First match wins: [{ when: { status: [409] } | { path: '$.code', equals: 'DUP' }, branch: 'duplicate' }]
    error_mapping: { type: [mongoose.Schema.Types.Mixed], default: [] },
    timeout_ms: { type: Number, default: null, min: 100, max: 120000 },
    retry: {
      max_attempts: { type: Number, default: null, min: 1, max: 10 },
      backoff_ms: { type: Number, default: null, min: 0, max: 60000 },
      // Statuses (numbers) and 'timeout' / 'network' that are retried
      retry_on: { type: [mongoose.Schema.Types.Mixed], default: undefined },
    },
    // Whether ai_turn nodes may list this action as a tool. Actions that send a file never can.
    ai_tool: {
      enabled: { type: Boolean, default: false },
      description: { type: String, default: '' },
    },
  },
  { _id: false }
);

const connectorSchema = new mongoose.Schema(
  {
    _id: { type: String, default: uuidv4 },
    organization: { type: String, ref: 'Organization', required: true },
    project: { type: String, ref: 'Project', required: true },
    name: { type: String, required: true, trim: true },
    description: { type: String, default: '' },
    base_url: { type: String, required: true, trim: true },
    default_headers: { type: mongoose.Schema.Types.Mixed, default: {} },
    timeout_ms: { type: Number, default: 10000, min: 100, max: 120000 },
    retry: {
      max_attempts: { type: Number, default: 2, min: 1, max: 10 },
      backoff_ms: { type: Number, default: 500, min: 0, max: 60000 },
    },
    // TLS certificates are always verified unless explicitly allowed here, with a reason
    tls: {
      allow_insecure: { type: Boolean, default: false },
      reason: { type: String, default: null },
    },
    auth: {
      type: {
        type: String,
        enum: ['none', 'api_key', 'bearer', 'basic', 'oauth2_client_credentials', 'jwt'],
        default: 'none',
      },
      // api_key
      key_name: String,
      key_location: { type: String, enum: ['header', 'query'], default: 'header' },
      key_value: String, // encrypted
      // bearer
      token: String, // encrypted
      // basic
      username: String,
      password: String, // encrypted
      // oauth2_client_credentials (and jwt with exchange)
      token_url: String,
      client_id: String,
      client_secret: String, // encrypted
      scope: String,
      audience: String,
      client_auth: { type: String, enum: ['basic', 'body'], default: 'body' },
      extra_params: { type: mongoose.Schema.Types.Mixed, default: undefined },
      // jwt: signs a JWT; used directly as bearer, or exchanged at token_url (RFC 7523)
      jwt_algorithm: { type: String, enum: ['HS256', 'HS384', 'HS512', 'RS256', 'RS384', 'RS512', 'ES256'], default: 'HS256' },
      secret: String, // encrypted (HS*)
      private_key: String, // encrypted (RS*/ES*), PEM
      key_id: String,
      issuer: String,
      subject: String,
      jwt_audience: String,
      ttl_seconds: { type: Number, default: 300 },
      claims: { type: mongoose.Schema.Types.Mixed, default: undefined },
      jwt_exchange: { type: Boolean, default: false },
      // Header used to send the token (default Authorization: Bearer <token>)
      header_name: { type: String, default: 'Authorization' },
      header_scheme: { type: String, default: 'Bearer' },
    },
    // Cached machine token (oauth2 / jwt exchange). Encrypted; never returned by the API.
    token_cache: {
      access_token: { type: String, select: false },
      token_type: { type: String, select: false },
      expires_at: { type: Date, select: false },
      fetched_at: { type: Date, select: false },
    },
    actions: [actionSchema],
    // Inbound trigger endpoint (outside system → Crafter)
    inbound: {
      enabled: { type: Boolean, default: false },
      secret: String, // encrypted; HMAC key for X-Crafter-Signature
      allow_api_key: { type: Boolean, default: true },
      // How to read the payload (JSONPath), see services/connectors/triggerService.js
      mapping: {
        event: { type: String, default: '$.event' },
        phone: { type: String, default: '$.participant.phone' },
        agent_id: { type: String, default: '$.agent_id' },
        idempotency_key: { type: String, default: '$.idempotency_key' },
        variables: { type: mongoose.Schema.Types.Mixed, default: undefined }, // { var: '$.path' }
        document_ref: { type: String, default: '$.document.reference' },
        document_status: { type: String, default: '$.document.status' },
        document_reason: { type: String, default: '$.document.reason' },
      },
    },
    health: {
      status: { type: String, enum: ['unknown', 'healthy', 'degraded', 'failing'], default: 'unknown' },
      last_success_at: { type: Date, default: null },
      last_error_at: { type: Date, default: null },
      last_error: { type: String, default: null },
      last_status_code: { type: Number, default: null },
      last_latency_ms: { type: Number, default: null },
      last_action: { type: String, default: null },
      consecutive_failures: { type: Number, default: 0 },
      checked_at: { type: Date, default: null },
    },
  },
  {
    timestamps: { createdAt: 'created_at', updatedAt: 'updated_at' },
    toJSON: {
      transform(doc, ret) {
        const { maskConnectorSecrets } = require('../services/connectors/connectorSecrets');
        return maskConnectorSecrets(ret);
      },
    },
  }
);

connectorSchema.index({ organization: 1, project: 1, name: 1 }, { unique: true });

connectorSchema.pre('save', function (next) {
  try {
    const { encryptConnectorSecrets } = require('../services/connectors/connectorSecrets');
    encryptConnectorSecrets(this);
    next();
  } catch (error) {
    next(error);
  }
});

module.exports = mongoose.model('Connector', connectorSchema);
