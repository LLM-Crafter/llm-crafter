'use strict';

jest.mock('../src/services/mediaAssetService', () => ({
  _gridfs: { put: jest.fn(), get: jest.fn(), delete: jest.fn() },
}));
jest.mock('../src/services/email/emailAgentService', () => ({
  processIncomingEmail: jest.fn(),
}));

const { serialize } = require('bson');
const JobQueue = require('../src/models/JobQueue');
const ProcessedEmail = require('../src/models/ProcessedEmail');
const { _gridfs: gridfs } = require('../src/services/mediaAssetService');
const emailAgentService = require('../src/services/email/emailAgentService');
const emailParser = require('../src/services/email/emailParser');
const rawEmailStore = require('../src/services/email/rawEmailStore');
const { handleIngestJob } = require('../src/services/email/workers/ingestWorker');

const MB = 1024 * 1024;
const MONGO_MAX_DOC = 16 * MB;
const base = { mail_account_id: 'acc-1', external_id: '1:42' };
const opts = { dedupKey: 'acc-1:1:42' };

beforeEach(() => {
  jest.resetAllMocks();
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  gridfs.put.mockResolvedValue('file-1');
});
afterEach(() => jest.restoreAllMocks());

describe('rawEmailStore.enqueueIngest', () => {
  test('keeps typical mail inline', async () => {
    const create = jest.spyOn(JobQueue, 'create').mockResolvedValue({ _id: 'job-1' });
    await rawEmailStore.enqueueIngest(base, Buffer.from('hello'), opts);
    const { payload } = create.mock.calls[0][0];
    expect((await rawEmailStore.load(payload)).toString()).toBe('hello');
    expect(gridfs.put).not.toHaveBeenCalled();
  });

  test.each([rawEmailStore.INLINE_MAX_BYTES, 13 * MB, 25 * MB])(
    'a %i byte email produces a job that fits in a MongoDB document',
    async size => {
      const create = jest.spyOn(JobQueue, 'create').mockResolvedValue({ _id: 'job-1' });
      const raw = Buffer.alloc(size, 65);
      await rawEmailStore.enqueueIngest(base, raw, opts);
      expect(serialize(create.mock.calls[0][0]).length).toBeLessThan(MONGO_MAX_DOC);
      if (size > rawEmailStore.INLINE_MAX_BYTES) {
        expect(gridfs.put.mock.calls[0][0]).toBe(raw);
        expect(create.mock.calls[0][0].payload).toEqual({ ...base, raw_file_id: 'file-1' });
        expect(gridfs.delete).not.toHaveBeenCalled();
      }
    }
  );

  test('removes the stored file when the job was already queued', async () => {
    jest.spyOn(JobQueue, 'create').mockRejectedValue(Object.assign(new Error('dup'), { code: 11000 }));
    await expect(rawEmailStore.enqueueIngest(base, Buffer.alloc(5 * MB), opts)).resolves.toBeNull();
    expect(gridfs.delete).toHaveBeenCalledWith('file-1');
  });

  test('removes the stored file and rethrows when enqueueing fails', async () => {
    jest.spyOn(JobQueue, 'create').mockRejectedValue(new Error('db down'));
    await expect(rawEmailStore.enqueueIngest(base, Buffer.alloc(5 * MB), opts)).rejects.toThrow('db down');
    expect(gridfs.delete).toHaveBeenCalledWith('file-1');
  });
});

describe('ingest worker with a stored raw email', () => {
  const payload = { ...base, raw_file_id: 'file-1' };
  const job = { _id: 'job-1' };
  const row = outcome =>
    jest.spyOn(ProcessedEmail, 'findOneAndUpdate').mockResolvedValue({ _id: 'p-1', outcome });

  test('processes the email, then deletes the file', async () => {
    row('pending');
    gridfs.get.mockResolvedValue(Buffer.from('From: a@example.com\r\nSubject: Hi\r\n\r\nBody'));
    emailAgentService.processIncomingEmail.mockImplementation(async () => {
      expect(gridfs.delete).not.toHaveBeenCalled();
      return { status: 'processed' };
    });
    await handleIngestJob(payload, job);
    expect(emailAgentService.processIncomingEmail.mock.calls[0][0].email.subject).toBe('Hi');
    expect(gridfs.delete).toHaveBeenCalledWith('file-1');
  });

  test('a storage error is retried, not recorded as failed', async () => {
    row('pending');
    const update = jest.spyOn(ProcessedEmail, 'updateOne').mockResolvedValue({});
    gridfs.get.mockRejectedValue(new Error('network'));
    await expect(handleIngestJob(payload, job)).rejects.toThrow('network');
    expect(update).not.toHaveBeenCalled();
    expect(gridfs.delete).not.toHaveBeenCalled();
  });

  test('keeps the file when processing fails', async () => {
    row('pending');
    gridfs.get.mockResolvedValue(Buffer.from('Subject: Hi\r\n\r\nBody'));
    emailAgentService.processIncomingEmail.mockRejectedValue(new Error('llm'));
    await expect(handleIngestJob(payload, job)).rejects.toThrow('llm');
    expect(gridfs.delete).not.toHaveBeenCalled();
  });

  test.each([['processed', 1], ['failed', 0]])('already %s → %i deletions', async (outcome, deletions) => {
    row(outcome);
    await handleIngestJob(payload, job);
    expect(gridfs.delete).toHaveBeenCalledTimes(deletions);
  });
});

describe('emailParser with embedded images', () => {
  const withImage = bytes => Buffer.from([
    'From: a@example.com',
    'Subject: Photo',
    'MIME-Version: 1.0',
    'Content-Type: multipart/related; boundary="b"',
    '',
    '--b',
    'Content-Type: text/html',
    '',
    '<p>Look</p><img src="cid:pic">',
    '--b',
    'Content-Type: image/png',
    'Content-ID: <pic>',
    'Content-Transfer-Encoding: base64',
    '',
    Buffer.alloc(bytes, 1).toString('base64').replace(/.{76}/g, '$&\r\n'),
    '--b--',
    '',
  ].join('\r\n'));

  test('small images stay inlined', async () => {
    const email = await emailParser.parseRaw(withImage(3000));
    expect(email.body_html).toContain('data:image/png;base64,');
  });

  test('large images stay out of the HTML but are kept as attachments', async () => {
    const email = await emailParser.parseRaw(withImage(3 * MB));
    expect(email.body_html).toContain('<p>Look</p><img src="cid:pic">');
    expect(email.attachments).toHaveLength(1);
    expect(email.attachments[0].content).toHaveLength(3 * MB);
  });
});
