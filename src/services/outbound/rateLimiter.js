'use strict';

/**
 * Cluster-wide rate limiting for outbound WhatsApp sends (Mongo, fixed windows).
 *
 * - Throughput: messages per second per phone number. Meta's default throughput
 *   is 80 msg/s per number (up to 1,000 for high-throughput numbers); Crafter
 *   uses OUTBOUND_MAX_MPS (default 20) unless a send asks for less.
 * - Messaging tier: business-initiated conversations with unique recipients
 *   per rolling 24 h (TIER_250, TIER_1K, TIER_10K, TIER_100K, unlimited),
 *   read from the Graph API and cached on the channel config.
 *
 * acquire() returns 0 when the message may go now, or how many ms to wait.
 */

const mongoose = require('mongoose');
const axios = require('axios');

const rateWindowSchema = new mongoose.Schema(
  {
    _id: String, // `${key}:${windowStart}`
    count: { type: Number, default: 0 },
    expires_at: { type: Date, required: true },
  },
  { versionKey: false }
);
rateWindowSchema.index({ expires_at: 1 }, { expireAfterSeconds: 0 });
const RateWindow = mongoose.models.RateWindow || mongoose.model('RateWindow', rateWindowSchema);

const MAX_MPS = Number(process.env.OUTBOUND_MAX_MPS) || 20;
const TIER_LIMITS = { TIER_50: 50, TIER_250: 250, TIER_1K: 1000, TIER_10K: 10000, TIER_100K: 100000, TIER_UNLIMITED: Infinity };
const TIER_CACHE_MS = 6 * 3600 * 1000;

/**
 * Take one slot in the current window of `windowMs` for `key`.
 * @returns {Promise<number>} 0 if allowed, else ms until the next window
 */
async function acquire(key, limit, windowMs = 1000) {
  if (!limit || limit === Infinity) return 0;
  const now = Date.now();
  const start = Math.floor(now / windowMs) * windowMs;
  const doc = await RateWindow.findOneAndUpdate(
    { _id: `${key}:${start}` },
    { $inc: { count: 1 }, $setOnInsert: { expires_at: new Date(start + windowMs * 5) } },
    { upsert: true, new: true }
  );
  if (doc.count <= limit) return 0;
  return start + windowMs - now + Math.floor(Math.random() * 50);
}

/** Per-second throughput for a phone number (send-level limits may be lower). */
function perSecondLimit(send) {
  const perSecond = send?.throttle?.per_second || MAX_MPS;
  return Math.min(perSecond, MAX_MPS);
}

/**
 * Messaging tier of a number, refreshed from the Graph API every 6 h.
 * @returns {Promise<{ tier: string|null, limit: number }>}
 */
async function messagingTier(channelConfig, channelService) {
  const ChannelConfig = require('../../models/ChannelConfig');
  const cached = channelConfig?.whatsapp?.messaging_limits;
  if (cached?.tier && cached.fetched_at && Date.now() - new Date(cached.fetched_at) < TIER_CACHE_MS) {
    return { tier: cached.tier, limit: TIER_LIMITS[cached.tier] ?? Infinity };
  }
  try {
    const creds = channelService.whatsappConfig.credentials;
    const token = channelService.safeDecrypt(creds.access_token);
    const res = await axios.get(`https://graph.facebook.com/v25.0/${creds.phone_number_id}`, {
      params: { fields: 'messaging_limit_tier,throughput' },
      headers: { Authorization: `Bearer ${token}` },
      timeout: 10000,
    });
    const tier = res.data?.messaging_limit_tier || null;
    await ChannelConfig.updateOne(
      { _id: channelConfig._id },
      { $set: { 'whatsapp.messaging_limits': { tier, throughput_level: res.data?.throughput?.level || null, fetched_at: new Date() } } }
    );
    return { tier, limit: TIER_LIMITS[tier] ?? Infinity };
  } catch {
    // Unknown tier: don't block sends, Meta enforces it anyway (error 131048 / 131056)
    return { tier: cached?.tier || null, limit: TIER_LIMITS[cached?.tier] ?? Infinity };
  }
}

module.exports = { acquire, perSecondLimit, messagingTier, TIER_LIMITS, RateWindow, MAX_MPS };
