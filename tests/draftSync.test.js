'use strict';

jest.mock('../src/services/email/gmailApiService', () => ({
  createDraft: jest.fn(),
  updateDraft: jest.fn(),
  deleteDraft: jest.fn()
}));
jest.mock('../src/services/email/microsoftGraphService', () => ({
  createDraft: jest.fn(),
  updateDraft: jest.fn(),
  deleteDraft: jest.fn()
}));
jest.mock('../src/services/email/transports/imapDraftTransport', () => ({
  appendDraft: jest.fn(),
  removeDraft: jest.fn()
}));

const OutboundEmail = require('../src/models/OutboundEmail');
const gmailApiService = require('../src/services/email/gmailApiService');
const imapDraftTransport = require('../src/services/email/transports/imapDraftTransport');
const draftService = require('../src/services/email/draftService');

const ids = { draftId: 'd1', messageId: 'm1', threadId: 't1' };

function account(provider, sync, extra = {}) {
  return {
    provider,
    ingest_mode: 'imap_poll',
    reply_policy: sync === undefined ? {} : { sync_drafts_to_mailbox: sync },
    ...extra
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(OutboundEmail, 'updateOne').mockResolvedValue({});
  gmailApiService.createDraft.mockResolvedValue(ids);
  gmailApiService.updateDraft.mockResolvedValue(ids);
  imapDraftTransport.appendDraft.mockResolvedValue(42);
});

test('mirrors drafts by default', async () => {
  const outbound = { _id: 'o1' };
  await draftService.create(account('gmail'), outbound);
  expect(gmailApiService.createDraft).toHaveBeenCalled();
  expect(outbound.provider_draft_id).toBe('d1');
});

test('create skips the mailbox when sync is off', async () => {
  const outbound = { _id: 'o1' };
  expect(await draftService.create(account('gmail', false), outbound)).toBeNull();
  expect(await draftService.create(account('imap', false), outbound)).toBeNull();
  expect(gmailApiService.createDraft).not.toHaveBeenCalled();
  expect(imapDraftTransport.appendDraft).not.toHaveBeenCalled();
  expect(OutboundEmail.updateOne).not.toHaveBeenCalled();
});

test('update does not create a remote draft when sync is off', async () => {
  const outbound = { _id: 'o1', provider_draft_id: null };
  expect(await draftService.update(account('gmail', false), outbound)).toBeNull();
  expect(gmailApiService.updateDraft).not.toHaveBeenCalled();
});

test('update keeps an already mirrored draft current when sync is off', async () => {
  const outbound = { _id: 'o1', provider_draft_id: 'd1' };
  await draftService.update(account('gmail', false), outbound);
  expect(gmailApiService.updateDraft).toHaveBeenCalledWith(expect.anything(), outbound);
});

test('remove still cleans up an existing draft when sync is off', async () => {
  await draftService.remove(account('gmail', false), { provider_draft_id: 'd1' });
  expect(gmailApiService.deleteDraft).toHaveBeenCalledWith(expect.anything(), 'd1');
});
