'use strict';

/**
 * Media maintenance sweeper (runs on every instance; one sweep at a time
 * cluster-wide through a distributed lock).
 *
 * - Deletes assets whose `delete_after` has passed. It is set by:
 *     · a flow's media.delete_after_forward, once an api_call delivered the file
 *       (after media.delete_after_forward_delay_minutes, default 0)
 *     · a flow's media.retention_days, when the media is received
 * - Applies ChannelConfig.whatsapp.media_retention_days to the agent's other assets.
 *
 * State lives in Mongo (`delete_after`), so nothing is lost on restart; the
 * interval only decides how soon after the due time a file is removed.
 */

const MediaAsset = require('../models/MediaAsset');
const ChannelConfig = require('../models/ChannelConfig');
const lockService = require('./distributedLockService');
const mediaAssetService = require('./mediaAssetService');

const INTERVAL_MS = (parseInt(process.env.MEDIA_MAINTENANCE_INTERVAL_SECONDS, 10) || 300) * 1000;
const BATCH = 200;

async function applyChannelRetention(now = new Date()) {
  const configs = await ChannelConfig.find({ 'whatsapp.media_retention_days': { $gt: 0 } })
    .select('agent whatsapp.media_retention_days')
    .lean();
  let marked = 0;
  for (const config of configs) {
    const days = config.whatsapp.media_retention_days;
    const cutoff = new Date(now.getTime() - days * 24 * 3600 * 1000);
    const result = await MediaAsset.updateMany(
      { agent: config.agent, deleted_at: null, delete_after: null, created_at: { $lt: cutoff } },
      { $set: { delete_after: now } }
    );
    marked += result.modifiedCount || 0;
  }
  return marked;
}

async function deleteDue(now = new Date()) {
  const due = await MediaAsset.find({ delete_after: { $lte: now }, deleted_at: null }).limit(BATCH);
  let deleted = 0;
  for (const asset of due) {
    try {
      const reason = asset.forwarded_at ? 'deleted_after_forward' : 'retention';
      if (await mediaAssetService.deleteAsset(asset, reason)) deleted++;
    } catch (error) {
      console.error(`[MediaMaintenance] Failed to delete ${asset._id}:`, error.message);
    }
  }
  return deleted;
}

async function sweep() {
  return lockService.withLock('media_maintenance', Math.max(INTERVAL_MS, 60000), async () => {
    const marked = await applyChannelRetention();
    const deleted = await deleteDue();
    if (marked || deleted) console.log(`[MediaMaintenance] marked ${marked}, deleted ${deleted} media file(s)`);
    return { marked, deleted };
  });
}

let timer = null;
function start() {
  if (timer) return;
  timer = setInterval(() => sweep().catch(err => console.error('[MediaMaintenance] sweep failed:', err.message)), INTERVAL_MS);
  timer.unref?.();
  console.log(`[MediaMaintenance] Sweeper started (every ${INTERVAL_MS / 1000}s)`);
}

module.exports = { start, sweep, deleteDue, applyChannelRetention };
