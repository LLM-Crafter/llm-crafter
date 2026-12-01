'use strict';

/**
 * Shared helpers for the external campaign API controllers.
 *
 * Errors are JSON: { error: <message>, code: <MACHINE_CODE>, details?: [...] }.
 * Every lookup by ID goes through `findScoped`, which pins the query to the
 * API key's organization and the URL's project (see middleware/tenantScope.js).
 */

const { scopedFilter } = require('../../middleware/tenantScope');

class HttpError extends Error {
  constructor(status, code, message, details = undefined) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

const notFound = what => new HttpError(404, `${what.toUpperCase().replace(/\s+/g, '_')}_NOT_FOUND`, `${what[0].toUpperCase()}${what.slice(1)} not found`);

/** Wraps an async handler: maps thrown errors with .status/.code to JSON responses. */
const handle = fn => async (req, res) => {
  try {
    await fn(req, res);
  } catch (error) {
    const status = error.status && error.status >= 400 && error.status < 600 ? error.status : error.name === 'ValidationError' ? 400 : 500;
    if (status >= 500) console.error('[CampaignAPI] error:', error);
    const body = {
      error: status >= 500 ? 'Internal server error' : error.message,
      code: error.code && typeof error.code === 'string' ? error.code : status === 400 ? 'VALIDATION_ERROR' : 'INTERNAL_ERROR',
    };
    if (error.details) body.details = error.details;
    if (error.name === 'ValidationError' && error.errors) {
      body.details = Object.values(error.errors).map(e => ({ path: e.path, message: e.message }));
    }
    res.status(status).json(body);
  }
};

async function findScoped(Model, req, id, { select = null, what = 'resource', extra = {}, lean = false } = {}) {
  if (!id) throw notFound(what);
  let query = Model.findOne(scopedFilter(req, { _id: String(id), ...extra }));
  if (select) query = query.select(select);
  if (lean) query = query.lean();
  const doc = await query;
  if (!doc) throw notFound(what);
  return doc;
}

function pagination(req, { max = 200, def = 50 } = {}) {
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || def, 1), max);
  const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
  return { limit, offset };
}

function requireFields(body, fields) {
  const missing = fields.filter(f => body?.[f] === undefined || body?.[f] === null || body?.[f] === '');
  if (missing.length) throw new HttpError(400, 'VALIDATION_ERROR', `Missing required field(s): ${missing.join(', ')}`);
}

/** Who made the change (for audit fields). */
const actor = req => (req.apiKey ? `api_key:${req.apiKey._id}` : req.user?._id ? `user:${req.user._id}` : null);

/** Public base URL of this instance (for signed download URLs). */
const baseUrl = req => process.env.PUBLIC_BASE_URL || `${req.protocol}://${req.get('host')}`;

module.exports = { HttpError, notFound, handle, findScoped, pagination, requireFields, actor, baseUrl };
