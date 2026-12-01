'use strict';

/**
 * MediaAssetService — storage-agnostic access to received media.
 *
 *   S3 (organization media_storage)  → when configured
 *   MongoDB GridFS (`crafter_media`) → otherwise, so media is never lost
 *   none                             → download failed; the provider media ID is kept and
 *                                      the file is fetched on demand (Meta keeps media ~30 days)
 *
 * Every stored file gets a MediaAsset; conversation messages reference it as
 * `channel_info.media[].file_id`.
 */

const crypto = require('crypto');
const mongoose = require('mongoose');
const MediaAsset = require('../models/MediaAsset');

const GRIDFS_BUCKET = 'crafter_media';
const GRIDFS_MAX_BYTES = (parseInt(process.env.MEDIA_GRIDFS_MAX_MB, 10) || 16) * 1024 * 1024;
const DOWNLOAD_URL_TTL_SEC = parseInt(process.env.MEDIA_DOWNLOAD_URL_TTL_SEC, 10) || 300;

function bucket() {
  if (!mongoose.connection?.db) throw new Error('MongoDB is not connected');
  return new mongoose.mongo.GridFSBucket(mongoose.connection.db, { bucketName: GRIDFS_BUCKET });
}

async function gridfsPut(buffer, { filename, mimeType, metadata }) {
  return new Promise((resolve, reject) => {
    const upload = bucket().openUploadStream(filename || 'file', { contentType: mimeType, metadata });
    upload.once('error', reject);
    upload.once('finish', () => resolve(String(upload.id)));
    upload.end(buffer);
  });
}

async function gridfsGet(key) {
  const chunks = [];
  const stream = bucket().openDownloadStream(new mongoose.Types.ObjectId(key));
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

async function gridfsDelete(key) {
  try {
    await bucket().delete(new mongoose.Types.ObjectId(key));
  } catch (error) {
    if (!/FileNotFound|File not found/i.test(error.message)) throw error;
  }
}

const sha256 = buffer => crypto.createHash('sha256').update(buffer).digest('hex');

/**
 * Store a buffer in GridFS and create its MediaAsset.
 */
async function storeInGridfs({ orgId, projectId, agentId, conversationId, participantId, channel, item, buffer, filename }) {
  if (buffer.length > GRIDFS_MAX_BYTES) {
    const err = new Error(`File exceeds the ${GRIDFS_MAX_BYTES / 1024 / 1024} MB limit`);
    err.code = 'file_too_large';
    throw err;
  }
  const key = await gridfsPut(buffer, {
    filename,
    mimeType: item.mime_type,
    metadata: { organization: String(orgId), agent: String(agentId), conversation: conversationId ? String(conversationId) : null },
  });
  return MediaAsset.create({
    organization: String(orgId),
    project: projectId ? String(projectId) : null,
    agent: String(agentId),
    conversation: conversationId ? String(conversationId) : null,
    participant: participantId || null,
    channel,
    storage: 'gridfs',
    key,
    type: item.type,
    mime_type: item.mime_type,
    size: buffer.length,
    filename,
    sha256: sha256(buffer),
    provider: channel,
    provider_media_id: item.provider_media_id || item.url || null,
  });
}

async function recordS3Asset({ orgId, projectId, agentId, conversationId, participantId, channel, item, buffer, key, filename }) {
  return MediaAsset.create({
    organization: String(orgId),
    project: projectId ? String(projectId) : null,
    agent: String(agentId),
    conversation: conversationId ? String(conversationId) : null,
    participant: participantId || null,
    channel,
    storage: 's3',
    key,
    type: item.type,
    mime_type: item.mime_type,
    size: buffer.length,
    filename,
    sha256: sha256(buffer),
    provider: channel,
    provider_media_id: item.provider_media_id || item.url || null,
  });
}

async function recordUnstoredAsset({ orgId, projectId, agentId, conversationId, participantId, channel, item, error }) {
  return MediaAsset.create({
    organization: String(orgId),
    project: projectId ? String(projectId) : null,
    agent: String(agentId),
    conversation: conversationId ? String(conversationId) : null,
    participant: participantId || null,
    channel,
    storage: 'none',
    key: null,
    type: item.type,
    mime_type: item.mime_type,
    size: item.file_size || null,
    filename: item.filename || null,
    provider: channel,
    provider_media_id: item.provider_media_id || item.url || null,
    deletion_reason: error ? `not_stored:${error}` : null,
  });
}

/**
 * File contents of an asset. Assets that were never stored are fetched from the
 * provider on demand (and stored, so the next read doesn't depend on it).
 * @returns {Promise<{ buffer: Buffer, mime_type: string, filename: string, asset: Object }>}
 */
async function getContent(assetOrId) {
  const asset = typeof assetOrId === 'string' ? await MediaAsset.findById(assetOrId) : assetOrId;
  if (!asset) throw Object.assign(new Error('Media not found'), { status: 404, code: 'MEDIA_NOT_FOUND' });
  if (asset.deleted_at) throw Object.assign(new Error('Media was deleted'), { status: 410, code: 'MEDIA_DELETED' });

  let buffer;
  if (asset.storage === 's3') {
    buffer = await require('./mediaStorageService').getBuffer(asset.organization, asset.key);
  } else if (asset.storage === 'gridfs') {
    buffer = await gridfsGet(asset.key);
  } else {
    buffer = await fetchFromProvider(asset);
  }
  return { buffer, mime_type: asset.mime_type || 'application/octet-stream', filename: asset.filename || `${asset._id}`, asset };
}

async function fetchFromProvider(asset) {
  if (!asset.provider_media_id) {
    throw Object.assign(new Error('Media is not stored and has no provider reference'), { status: 404, code: 'MEDIA_UNAVAILABLE' });
  }
  const channelOrchestrator = require('./channelOrchestrator');
  const mediaStorageService = require('./mediaStorageService');
  await channelOrchestrator.initializeChannelsForAgent(asset.agent);
  const service = channelOrchestrator.getChannelService(asset.agent, asset.channel || 'whatsapp');
  if (!service) throw Object.assign(new Error('Channel not configured'), { status: 409, code: 'MEDIA_UNAVAILABLE' });
  const buffer = await mediaStorageService._downloadFromProvider(
    { type: asset.type, url: asset.provider_media_id, mime_type: asset.mime_type },
    service,
    asset.channel || 'whatsapp'
  );
  if (!buffer) throw Object.assign(new Error('Provider did not return the media'), { status: 502, code: 'MEDIA_UNAVAILABLE' });
  // Keep it now that we have it
  try {
    const key = await gridfsPut(buffer, { filename: asset.filename, mimeType: asset.mime_type, metadata: { organization: asset.organization } });
    await MediaAsset.updateOne({ _id: asset._id }, { $set: { storage: 'gridfs', key, size: buffer.length, sha256: sha256(buffer) } });
  } catch (error) {
    console.error('[MediaAsset] Could not store fetched media (non-fatal):', error.message);
  }
  return buffer;
}

/** Delete the stored file (S3 / GridFS) and mark the asset deleted. Idempotent. */
async function deleteAsset(assetOrId, reason) {
  const asset = typeof assetOrId === 'string' ? await MediaAsset.findById(assetOrId) : assetOrId;
  if (!asset || asset.deleted_at) return false;
  if (asset.storage === 's3' && asset.key) {
    await require('./mediaStorageService').deleteObject(asset.organization, asset.key);
  } else if (asset.storage === 'gridfs' && asset.key) {
    await gridfsDelete(asset.key);
  }
  await MediaAsset.updateOne({ _id: asset._id }, { $set: { deleted_at: new Date(), deletion_reason: reason || 'deleted' } });
  await require('./eventService').emitSafe('media.deleted', {
    organization: asset.organization,
    project: asset.project,
    agent: asset.agent,
    participant: asset.participant,
    conversation: asset.conversation,
    data: { media_id: asset._id, reason: reason || 'deleted' },
    dedupKey: `media.deleted:${asset._id}`,
  });
  return true;
}

/** Delete every asset of some conversations (GDPR retention / erasure). */
async function deleteForConversations(conversationIds, reason) {
  if (!conversationIds?.length) return 0;
  const assets = await MediaAsset.find({ conversation: { $in: conversationIds.map(String) }, deleted_at: null });
  let deleted = 0;
  for (const asset of assets) {
    try {
      if (await deleteAsset(asset, reason)) deleted++;
    } catch (error) {
      console.error(`[MediaAsset] Failed to delete ${asset._id}:`, error.message);
    }
  }
  return deleted;
}

// ─── Short-lived download URLs ──────────────────────────────────────────────

function urlSigningKey() {
  return crypto.createHash('sha256').update(`media-url:${process.env.ENCRYPTION_KEY || ''}`).digest();
}

function signDownload(assetId, expires) {
  return crypto.createHmac('sha256', urlSigningKey()).update(`${assetId}.${expires}`).digest('hex');
}

function verifyDownload(assetId, expires, sig) {
  if (!expires || !sig || Number(expires) < Math.floor(Date.now() / 1000)) return false;
  const expected = Buffer.from(signDownload(assetId, expires), 'hex');
  const given = Buffer.from(String(sig), 'hex');
  return expected.length === given.length && crypto.timingSafeEqual(expected, given);
}

/**
 * A short-lived URL to download an asset: S3 presigned URL, or a signed Crafter URL.
 * @param {Object} asset
 * @param {string} baseUrl - public base URL of this Crafter instance
 */
async function downloadUrl(asset, baseUrl, ttlSec = DOWNLOAD_URL_TTL_SEC) {
  if (asset.storage === 's3') {
    const url = await require('./mediaStorageService').getPresignedUrl(asset.organization, asset.key, ttlSec);
    if (url) return { url, expires_at: new Date(Date.now() + ttlSec * 1000) };
  }
  const expires = Math.floor(Date.now() / 1000) + ttlSec;
  const sig = signDownload(asset._id, expires);
  return {
    url: `${String(baseUrl).replace(/\/+$/, '')}/api/v1/external/media/${asset._id}/download?expires=${expires}&sig=${sig}`,
    expires_at: new Date(expires * 1000),
  };
}

module.exports = {
  GRIDFS_BUCKET,
  storeInGridfs,
  recordS3Asset,
  recordUnstoredAsset,
  getContent,
  deleteAsset,
  deleteForConversations,
  downloadUrl,
  verifyDownload,
  _gridfs: { put: gridfsPut, get: gridfsGet, delete: gridfsDelete },
};
