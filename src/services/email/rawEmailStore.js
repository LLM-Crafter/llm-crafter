'use strict';

/**
 * RawEmailStore — carries the raw RFC822 bytes of an inbound email from a
 * poller to the ingest worker.
 *
 * Typical mail travels inline in the job (`raw_base64`). MongoDB documents are
 * limited to 16 MB and base64 adds a third, so larger mail is written to GridFS
 * and the job only carries its id (`raw_file_id`). Without this, one large
 * email fails to enqueue on every poll and blocks the whole mailbox, because
 * the poller cannot move its cursor past it.
 */

const jobQueue = require('../jobQueueService');
const { _gridfs: gridfs } = require('../mediaAssetService');

const QUEUE_NAME = 'email.ingest';
const INLINE_MAX_BYTES = 4 * 1024 * 1024;

async function remove(fileId) {
  if (!fileId) {return;}
  try {
    await gridfs.delete(fileId);
  } catch (error) {
    console.error(`[RawEmailStore] could not delete raw email ${fileId}:`, error.message);
  }
}

/**
 * Enqueue an `email.ingest` job for a raw message.
 *
 * @param {Object} payload - job payload without the raw bytes
 * @param {Buffer} raw     - raw RFC822 bytes
 * @param {Object} opts    - jobQueue.enqueue options
 * @returns {Promise<Object|null>} the job, or null when it was already queued
 */
async function enqueueIngest(payload, raw, opts) {
  if (raw.length <= INLINE_MAX_BYTES) {
    return jobQueue.enqueue(
      QUEUE_NAME,
      { ...payload, raw_base64: raw.toString('base64') },
      opts
    );
  }

  const fileId = await gridfs.put(raw, {
    filename: 'email.eml',
    mimeType: 'message/rfc822',
    metadata: {
      kind: 'email_raw',
      mail_account: String(payload.mail_account_id),
      external_id: payload.external_id
    }
  });

  let job = null;
  try {
    job = await jobQueue.enqueue(
      QUEUE_NAME,
      { ...payload, raw_file_id: fileId },
      opts
    );
  } finally {
    // Duplicate or failed enqueue: no job references the file.
    if (!job) {await remove(fileId);}
  }
  return job;
}

/** Raw bytes of an ingest job payload. */
async function load({ raw_base64, raw_file_id }) {
  return raw_file_id
    ? gridfs.get(raw_file_id)
    : Buffer.from(raw_base64, 'base64');
}

module.exports = { enqueueIngest, load, remove, INLINE_MAX_BYTES };
