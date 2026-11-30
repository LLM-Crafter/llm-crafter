/**
 * Media Storage Service
 * Downloads media from channel providers and stores it: in the organization's S3
 * bucket when configured, otherwise in MongoDB GridFS (see mediaAssetService).
 */

const { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand } = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
const { v4: uuidv4 } = require('uuid');
const path = require('path');
const axios = require('axios');
const encryption = require('../utils/encryption');
const Organization = require('../models/Organization');

class MediaStorageService {
  constructor() {
    // Cache S3 clients per org to avoid re-creating on every request
    this._clients = new Map();
  }

  /**
   * Get or create an S3 client for an organization
   * @param {Object} mediaStorage - Organization.media_storage config
   * @returns {S3Client}
   */
  _getClient(mediaStorage) {
    const creds = mediaStorage.credentials;
    const cacheKey = `${creds.bucket}_${creds.region}_${creds.endpoint || ''}`;

    if (this._clients.has(cacheKey)) {
      return this._clients.get(cacheKey);
    }

    const accessKeyId = encryption.isEncrypted(creds.access_key_id)
      ? encryption.decrypt(creds.access_key_id)
      : creds.access_key_id;

    const secretAccessKey = encryption.isEncrypted(creds.secret_access_key)
      ? encryption.decrypt(creds.secret_access_key)
      : creds.secret_access_key;

    const clientConfig = {
      region: creds.region || 'us-east-1',
      credentials: {
        accessKeyId,
        secretAccessKey,
      },
    };

    if (creds.endpoint) {
      clientConfig.endpoint = creds.endpoint;
      clientConfig.forcePathStyle = true; // Required for MinIO / S3-compatible
    }

    const client = new S3Client(clientConfig);
    this._clients.set(cacheKey, client);
    return client;
  }

  /**
   * Build the S3 object key for a media file
   * @param {Object} mediaStorage - Organization.media_storage config
   * @param {string} orgId - Organization ID
   * @param {string} agentId - Agent ID
   * @param {string} conversationId - Conversation ID
   * @param {string} originalFilename - Original filename or generated name
   * @returns {string}
   */
  _buildKey(mediaStorage, orgId, agentId, conversationId, originalFilename) {
    const parts = [
      mediaStorage.base_path,
      orgId,
      agentId,
      conversationId,
      originalFilename,
    ].filter(Boolean);

    return parts.join('/');
  }

  /**
   * Determine a safe filename from media metadata
   * @param {Object} mediaItem - Normalized media item { type, url, mime_type, filename }
   * @returns {string}
   */
  _generateFilename(mediaItem) {
    if (mediaItem.filename) {
      return mediaItem.filename;
    }

    const ext = this._mimeToExtension(mediaItem.mime_type) || 'bin';
    return `${uuidv4()}.${ext}`;
  }

  /**
   * Map common MIME types to file extensions
   */
  _mimeToExtension(mimeType) {
    const map = {
      'image/jpeg': 'jpg',
      'image/png': 'png',
      'image/webp': 'webp',
      'image/gif': 'gif',
      'audio/ogg': 'ogg',
      'audio/mpeg': 'mp3',
      'video/mp4': 'mp4',
      'application/pdf': 'pdf',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
    };
    return map[mimeType] || null;
  }

  async storeBuffer({ orgId, agentId, conversationId, buffer, filename, mimeType }) {
    const org = await Organization.findById(orgId).select('media_storage').lean();
    const mediaStorage = org?.media_storage;
    if (!mediaStorage?.enabled || !mediaStorage?.credentials?.bucket) {
      throw new Error('Media storage is not configured for this organization');
    }
    const allowedTypes = mediaStorage.allowed_mime_types || [];
    if (allowedTypes.length > 0 && !this._isMimeAllowed(mimeType, allowedTypes)) {
      throw new Error(`MIME type ${mimeType} is not allowed`);
    }
    const maxSizeBytes = (mediaStorage.max_file_size_mb || 10) * 1024 * 1024;
    if (buffer.length > maxSizeBytes) {
      throw new Error(`File exceeds the ${mediaStorage.max_file_size_mb || 10} MB limit`);
    }
    const storedName = `${uuidv4()}-${path.basename(filename || `attachment.${this._mimeToExtension(mimeType) || 'bin'}`)}`;
    const key = this._buildKey(
      mediaStorage,
      orgId,
      agentId,
      conversationId,
      storedName
    );
    await this._getClient(mediaStorage).send(new PutObjectCommand({
      Bucket: mediaStorage.credentials.bucket,
      Key: key,
      Body: buffer,
      ContentType: mimeType,
    }));
    return { key, storedName };
  }

  async getBuffer(orgId, s3Key) {
    const org = await Organization.findById(orgId).select('media_storage').lean();
    const mediaStorage = org?.media_storage;
    if (!mediaStorage?.enabled || !mediaStorage?.credentials?.bucket) {
      throw new Error('Media storage is not configured for this organization');
    }
    const response = await this._getClient(mediaStorage).send(new GetObjectCommand({
      Bucket: mediaStorage.credentials.bucket,
      Key: s3Key,
    }));
    const chunks = [];
    for await (const chunk of response.Body) {
      chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  }

  /**
   * Download media from a channel provider and store it, so it is never lost:
   * in the organization's S3 bucket when configured, otherwise in MongoDB GridFS.
   * Every item gets a MediaAsset (returned as `file_id`), and the provider media
   * ID is always kept, so even a failed download can be fetched again later.
   *
   * @param {Object} params
   * @param {string} params.orgId           - Organization ID
   * @param {string} [params.projectId]     - Project ID
   * @param {string} params.agentId         - Agent ID
   * @param {string} params.conversationId  - Conversation ID
   * @param {string} [params.participantId] - Participant ID
   * @param {Array}  params.mediaItems      - Normalized media array from channel service
   * @param {Object} params.channelService  - The channel service instance (for credentials)
   * @param {string} params.channel         - Channel name (e.g. 'whatsapp')
   * @returns {Promise<Array>} - Stored media objects
   */
  async processAndStore({ orgId, projectId = null, agentId, conversationId, participantId = null, mediaItems, channelService, channel }) {
    if (!mediaItems || mediaItems.length === 0) return [];
    const mediaAssetService = require('./mediaAssetService');

    // Load org's media storage config
    const org = await Organization.findById(orgId).select('media_storage').lean();
    const mediaStorage = org?.media_storage;
    const useS3 = Boolean(mediaStorage?.enabled && mediaStorage?.credentials?.bucket);

    const allowedTypes = useS3 ? mediaStorage.allowed_mime_types || [] : [];
    const maxSizeBytes = useS3 ? (mediaStorage.max_file_size_mb || 10) * 1024 * 1024 : null;
    const assetCtx = { orgId, projectId, agentId, conversationId, participantId, channel };
    const results = [];

    const unstored = async (item, error, extra = {}) => {
      let asset = null;
      try {
        asset = await mediaAssetService.recordUnstoredAsset({ ...assetCtx, item, error });
      } catch (assetErr) {
        console.error('[MediaStorage] Could not record media reference:', assetErr.message);
      }
      return {
        file_id: asset ? asset._id : undefined,
        type: item.type,
        url: null,
        mime_type: item.mime_type,
        file_size: extra.file_size ?? item.file_size ?? null,
        filename: item.filename || null,
        stored: false,
        storage: 'none',
        provider_media_id: item.url || null,
        error,
      };
    };

    for (const item of mediaItems) {
      try {
        // Download first — some channels (Instagram/Messenger) don't expose a MIME
        // type in the webhook, so it's detected from the response below.
        const mediaBuffer = await this._downloadFromProvider(item, channelService, channel);

        if (!mediaBuffer) {
          console.warn(`[MediaStorage] Failed to download media from provider`);
          results.push(await unstored(item, 'download_failed'));
          continue;
        }

        if (allowedTypes.length > 0 && !this._isMimeAllowed(item.mime_type, allowedTypes)) {
          console.warn(`[MediaStorage] MIME type ${item.mime_type} not allowed for org ${orgId}`);
          results.push(await unstored(item, 'mime_type_not_allowed'));
          continue;
        }

        if (maxSizeBytes && mediaBuffer.length > maxSizeBytes) {
          console.warn(`[MediaStorage] File too large: ${mediaBuffer.length} bytes (max ${maxSizeBytes})`);
          results.push(await unstored(item, 'file_too_large', { file_size: mediaBuffer.length }));
          continue;
        }

        const filename = this._generateFilename(item);
        let asset;
        let url = null;

        if (useS3) {
          const key = this._buildKey(mediaStorage, orgId, agentId, conversationId, filename);
          await this._getClient(mediaStorage).send(new PutObjectCommand({
            Bucket: mediaStorage.credentials.bucket,
            Key: key,
            Body: mediaBuffer,
            ContentType: item.mime_type,
          }));
          console.log(`[MediaStorage] Uploaded ${key} to S3 (${mediaBuffer.length} bytes)`);
          asset = await mediaAssetService.recordS3Asset({ ...assetCtx, item, buffer: mediaBuffer, key, filename });
          url = key; // S3 key — we generate presigned URLs on read
        } else {
          asset = await mediaAssetService.storeInGridfs({ ...assetCtx, item, buffer: mediaBuffer, filename });
          console.log(`[MediaStorage] Stored ${filename} in GridFS (${mediaBuffer.length} bytes)`);
        }

        results.push({
          file_id: asset._id,
          type: item.type,
          url,
          mime_type: item.mime_type,
          file_size: mediaBuffer.length,
          filename,
          stored: true,
          storage: asset.storage,
          provider_media_id: item.url || null,
        });
      } catch (err) {
        console.error(`[MediaStorage] Error processing media item:`, err.message);
        results.push(await unstored(item, err.code || err.message));
      }
    }

    return results;
  }

  /**
   * Delete an object from the organization's S3 bucket. Missing objects are not an error.
   */
  async deleteObject(orgId, s3Key) {
    const org = await Organization.findById(orgId).select('media_storage').lean();
    const mediaStorage = org?.media_storage;
    if (!mediaStorage?.enabled || !mediaStorage?.credentials?.bucket) {
      throw new Error('Media storage is not configured for this organization');
    }
    await this._getClient(mediaStorage).send(new DeleteObjectCommand({
      Bucket: mediaStorage.credentials.bucket,
      Key: s3Key,
    }));
  }

  /**
   * Generate a presigned URL for a stored media file
   * @param {string} orgId - Organization ID
   * @param {string} s3Key - The S3 object key
   * @param {number} expiresIn - URL expiration in seconds (default 1 hour)
   * @returns {Promise<string|null>} - Presigned URL or null if no S3 config
   */
  async getPresignedUrl(orgId, s3Key, expiresIn = 3600) {
    const org = await Organization.findById(orgId).select('media_storage').lean();
    const mediaStorage = org?.media_storage;

    if (!mediaStorage?.enabled || !mediaStorage?.credentials?.bucket) {
      return null;
    }

    const client = this._getClient(mediaStorage);

    const command = new GetObjectCommand({
      Bucket: mediaStorage.credentials.bucket,
      Key: s3Key,
    });

    return getSignedUrl(client, command, { expiresIn });
  }

  /**
   * Download media binary from a channel provider
   * @param {Object} mediaItem - { type, url (media ID or URL), mime_type }
   * @param {Object} channelService - Channel service instance
   * @param {string} channel - Channel name
   * @returns {Promise<Buffer|null>}
   */
  async _downloadFromProvider(mediaItem, channelService, channel) {
    if (channel === 'whatsapp') {
      return this._downloadWhatsAppMedia(mediaItem, channelService);
    }
    if (channel === 'instagram' || channel === 'messenger') {
      return this._downloadDirectUrlMedia(mediaItem);
    }
    if (channel === 'telegram') {
      return this._downloadTelegramMedia(mediaItem, channelService);
    }
    // Other channels can be added here
    return null;
  }

  /**
   * Download media from a direct CDN URL (Instagram/Messenger attachment payloads).
   * Also backfills mediaItem.mime_type from the response's Content-Type header,
   * since these webhooks don't include a MIME type.
   */
  async _downloadDirectUrlMedia(mediaItem) {
    if (!mediaItem.url) return null;

    const response = await axios.get(mediaItem.url, { responseType: 'arraybuffer' });

    if (!mediaItem.mime_type) {
      const contentType = response.headers['content-type'];
      if (contentType) {
        mediaItem.mime_type = contentType.split(';')[0].trim();
      }
    }

    return Buffer.from(response.data);
  }

  /**
   * Download media from Telegram by resolving the file_id to a downloadable URL first
   */
  async _downloadTelegramMedia(mediaItem, channelService) {
    const fileUrl = await channelService.getFileUrl(mediaItem.file_id || mediaItem.url);
    if (!fileUrl) return null;

    const response = await axios.get(fileUrl, { responseType: 'arraybuffer' });
    return Buffer.from(response.data);
  }

  /**
   * Download media from WhatsApp (Meta or Twilio)
   * @param {Object} mediaItem - Normalized media item
   * @param {Object} channelService - WhatsApp service instance
   * @returns {Promise<Buffer|null>}
   */
  async _downloadWhatsAppMedia(mediaItem, channelService) {
    const provider = channelService.whatsappConfig.provider;

    if (provider === 'meta') {
      return this._downloadMetaMedia(mediaItem, channelService);
    } else if (provider === 'twilio') {
      return this._downloadTwilioMedia(mediaItem, channelService);
    }

    return null;
  }

  /**
   * Download media from Meta's Graph API
   * Meta gives a media ID. We first GET the media URL, then download the binary.
   */
  async _downloadMetaMedia(mediaItem, channelService) {
    const accessToken = channelService.safeDecrypt(
      channelService.whatsappConfig.credentials.access_token
    );

    // Step 1: Get the download URL from the media ID
    const metaResponse = await axios.get(
      `https://graph.facebook.com/v25.0/${mediaItem.url}`,
      {
        headers: { Authorization: `Bearer ${accessToken}` },
      }
    );

    const downloadUrl = metaResponse.data.url;
    if (!downloadUrl) return null;

    // Step 2: Download the binary
    const fileResponse = await axios.get(downloadUrl, {
      headers: { Authorization: `Bearer ${accessToken}` },
      responseType: 'arraybuffer',
    });

    return Buffer.from(fileResponse.data);
  }

  /**
   * Download media from Twilio
   * Twilio gives a direct URL behind Basic auth.
   */
  async _downloadTwilioMedia(mediaItem, channelService) {
    const authToken = channelService.safeDecrypt(
      channelService.whatsappConfig.credentials.auth_token
    );

    const response = await axios.get(mediaItem.url, {
      auth: {
        username: channelService.whatsappConfig.credentials.account_sid,
        password: authToken,
      },
      responseType: 'arraybuffer',
    });

    return Buffer.from(response.data);
  }

  /**
   * Check if a MIME type is in the allowed list (supports wildcards like 'image/*')
   */
  _isMimeAllowed(mimeType, allowedList) {
    if (!mimeType) return false;
    return allowedList.some(allowed => {
      if (allowed === mimeType) return true;
      if (allowed.endsWith('/*')) {
        const prefix = allowed.slice(0, -2);
        return mimeType.startsWith(prefix + '/');
      }
      return false;
    });
  }

  /**
   * Clear cached S3 clients (useful after credential rotation)
   */
  clearClientCache() {
    this._clients.clear();
  }
}

module.exports = new MediaStorageService();
