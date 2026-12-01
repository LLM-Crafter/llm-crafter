/**
 * Channel Controller
 * Handles webhook endpoints and channel configuration
 */

const channelOrchestrator = require('../services/channelOrchestrator');
const ChannelConfig = require('../models/ChannelConfig');
const Agent = require('../models/Agent');
const encryption = require('../utils/encryption');
const channelInboundService = require('../services/channelInboundService');
const { verifyMetaRequest } = require('../utils/metaSignature');
const {
  WhatsAppSettingsError,
  mergeWelcomeMessage,
  parseIgnoredContacts,
} = require('../utils/whatsappContactSettings');

// Channels whose shared Meta webhook is routed by an account ID stored in the config.
// An account can only be connected to one agent at a time (see updateChannelConfig).
const SHARED_WEBHOOK_ACCOUNTS = [
  { channel: 'whatsapp', key: 'phone_number_id' },
  { channel: 'instagram', key: 'page_id' },
  { channel: 'messenger', key: 'page_id' },
];

/** A Cloud API payload (as opposed to Twilio's form posts). */
const isMetaPayload = body => body?.object === 'whatsapp_business_account';

/**
 * Per-channel app secrets for the numbers in a shared webhook, on top of META_APP_SECRET.
 * Lets a deployment where customers bring their own Meta app verify those webhooks too.
 */
const sharedWebhookSecrets = async body => {
  const ids = [...new Set(
    (body?.entry || [])
      .flatMap(entry => entry.changes || [])
      .map(change => change?.value?.metadata?.phone_number_id)
      .filter(Boolean)
  )];
  if (ids.length === 0) return [];
  try {
    const configs = await ChannelConfig.find({ 'whatsapp.credentials.phone_number_id': { $in: ids } })
      .select('whatsapp.credentials.app_secret')
      .lean();
    return (configs || []).map(c => c?.whatsapp?.credentials?.app_secret).filter(Boolean);
  } catch {
    return [];
  }
};

/**
 * Enabled configs for an account whose agent still exists (configs left behind by
 * deleted agents are skipped), most recently updated first.
 * @returns {Promise<Array<{agent, organization, agent_name}>>}
 */
const findConfigsForAccount = async (channel, key, accountId, excludeAgentId = null) => {
  const filter = {
    [`${channel}.credentials.${key}`]: accountId,
    [`${channel}.enabled`]: true,
  };
  if (excludeAgentId) filter.agent = { $ne: excludeAgentId };

  const configs = await ChannelConfig.find(filter)
    .sort({ updatedAt: -1 })
    .select('agent organization')
    .lean();
  if (configs.length === 0) return [];

  const agents = await Agent.find({ _id: { $in: configs.map(c => c.agent) } })
    .select('name')
    .lean();
  const names = new Map(agents.map(a => [String(a._id), a.name]));
  return configs
    .filter(c => names.has(String(c.agent)))
    .map(c => ({ ...c, agent_name: names.get(String(c.agent)) }));
};

/**
 * Resolve which agent a shared webhook for `accountId` belongs to. Configs saved before
 * duplicate connections were rejected can still share an account, so prefer the most
 * recently updated one.
 * @returns {Promise<string|null>} agent ID
 */
const findAgentForAccount = async (channel, key, accountId) => {
  const configs = await findConfigsForAccount(channel, key, accountId);
  if (configs.length > 1) {
    console.warn(
      `[${channel}] ${configs.length} enabled configs share ${key} ${accountId} — routing to ${configs[0].agent}`
    );
  }
  return configs[0]?.agent || null;
};

// WhatsApp coexistence sync webhooks. They arrive in bulk and hold personal data, and we
// don't import them, so they are never logged in full or routed to an agent.
const WHATSAPP_SYNC_FIELDS = new Set(['history', 'smb_app_state_sync']);

const summarizeWhatsAppSyncChange = ({ field, value }) => {
  const summary = { field, phone_number_id: value?.metadata?.phone_number_id };
  if (field !== 'history') return summary;

  // Absent on media chunks, which have no `history` wrapper. Error 2593109 means the
  // business declined to share history, which is expected.
  const history = value?.history?.[0];
  return {
    ...summary,
    phase: history?.metadata?.phase,
    chunk_order: history?.metadata?.chunk_order,
    progress: history?.metadata?.progress,
    error_code: history?.errors?.[0]?.code,
  };
};

const logWhatsAppWebhook = (label, body) => {
  const changes = (body?.entry || []).flatMap(entry => entry.changes || []);
  const syncChanges = changes.filter(change => WHATSAPP_SYNC_FIELDS.has(change.field));

  if (syncChanges.length === 0) {
    console.log(`[WhatsApp] Received ${label}:`, JSON.stringify(body, null, 2));
    return;
  }
  for (const change of syncChanges) {
    console.log(`[WhatsApp] Received ${label}:`, summarizeWhatsAppSyncChange(change));
  }
};

/**
 * account_update has no phone_number_id, so it routes by WABA, which can back several
 * configs. PARTNER_REMOVED disables them but keeps the credentials, so the customer can
 * reconnect. Other events are ignored.
 */
const handleWhatsAppAccountUpdate = async value => {
  if (value?.event !== 'PARTNER_REMOVED') return;

  const wabaId = value.waba_info?.waba_id;
  const filter = {
    'whatsapp.credentials.waba_id': wabaId,
    'whatsapp.enabled': true,
  };
  const configs = wabaId ? await ChannelConfig.find(filter).select('agent').lean() : [];
  if (configs.length === 0) {
    console.warn(`[WhatsApp] No enabled config for ${value.event} on waba_id: ${wabaId}`);
    return;
  }

  await ChannelConfig.updateMany(filter, {
    $set: {
      'whatsapp.enabled': false,
      'whatsapp.disconnection': {
        event: value.event,
        reason: value.disconnection_info?.reason,
        initiated_by: value.disconnection_info?.initiated_by,
        at: new Date(),
      },
    },
  });
  configs.forEach(config => channelOrchestrator.clearAgentCache(config.agent));
  console.log(
    `[WhatsApp] ${value.event} disabled ${configs.length} config(s) on waba_id ${wabaId}`,
    value.disconnection_info
  );
};

/**
 * Splits a Meta webhook into one single-change webhook per change, since handleMetaWebhook
 * reads the first change. Other formats (Twilio, 360dialog) pass through as they are.
 */
const splitWhatsAppWebhook = body => {
  const webhooks = (body?.entry || []).flatMap(entry =>
    (entry.changes || []).map(change => ({ ...body, entry: [{ ...entry, changes: [change] }] }))
  );
  return webhooks.length > 0 ? webhooks : [body];
};

/**
 * Writes the routed webhooks to the durable inbound queue (channelInboundService), in order.
 * Rejects if one can't be stored, so the caller answers 500 and Meta redelivers; webhooks
 * already stored are deduplicated by message ID when that happens.
 */
const enqueueWhatsAppWebhooks = async (routed, ip) => {
  for (const { agentId, body } of routed) {
    await channelInboundService.enqueueInbound({ agentId, channel: 'whatsapp', body, ip });
  }
};

/**
 * Rejects a Meta webhook POST whose X-Hub-Signature-256 doesn't match the known app
 * secret(s). Webhooks for which no secret is known pass unverified, unless
 * META_WEBHOOK_SIGNATURE_REQUIRED=true.
 * @returns {boolean} true if the request may continue
 */
const unverifiedWarned = new Set();
const checkMetaSignature = async (req, res, label, loadExtraSecrets = null) => {
  // Every known secret counts: META_APP_SECRET plus the channel's own app_secret.
  // With none known, the webhook is accepted unverified (unless META_WEBHOOK_SIGNATURE_REQUIRED).
  let verdict = verifyMetaRequest(req);
  const matched = verdict.ok && verdict.reason !== 'unverified_no_app_secret'; // or check disabled
  // Per-channel secrets are only looked up when META_APP_SECRET didn't already settle it
  // ('missing_signature' only happens once a secret is known, so it's final)
  if (!matched && verdict.reason !== 'missing_signature' && loadExtraSecrets) {
    const extraSecrets = (await loadExtraSecrets()).filter(Boolean);
    if (extraSecrets.length > 0) verdict = verifyMetaRequest(req, { extraSecrets });
  }
  if (verdict.ok) {
    if (verdict.reason === 'unverified_no_app_secret' && !unverifiedWarned.has(label)) {
      unverifiedWarned.add(label);
      console.warn(`[${label}] Accepting Meta webhooks without signature verification: no app secret is known for them (set META_APP_SECRET or the channel's app_secret)`);
    }
    return true;
  }
  console.warn(`[${label}] Rejected webhook: ${verdict.reason}`);
  res.status(401).json({ error: 'Invalid webhook signature', code: 'INVALID_SIGNATURE' });
  return false;
};

/** Meta webhook fields about message templates. They carry the WABA ID, not a phone_number_id. */
const WHATSAPP_TEMPLATE_FIELDS = new Set([
  'message_template_status_update',
  'template_category_update',
  'message_template_quality_update',
  'message_template_components_update',
]);

// ===== WEBHOOK HANDLERS =====

/**
 * WhatsApp webhook handler
 */
const handleWhatsAppWebhook = async (req, res) => {
  try {
    const agentId = req.params.agentId;

    // WhatsApp webhook verification (for Meta)
    if (req.method === 'GET') {
      const mode = req.query['hub.mode'];
      const token = req.query['hub.verify_token'];
      const challenge = req.query['hub.challenge'];

      const channelConfig = await ChannelConfig.findOne({ agent: agentId });

      if (
        mode === 'subscribe' &&
        token === channelConfig?.whatsapp?.verify_token
      ) {
        console.log('[WhatsApp] Webhook verified');
        return res.status(200).send(challenge);
      } else {
        return res.status(403).send('Verification failed');
      }
    }

    const channelConfig = await ChannelConfig.findOne({ agent: agentId })
      .select('whatsapp.provider whatsapp.credentials.app_secret')
      .lean();
    // Meta signs its webhooks; Twilio and 360dialog use their own schemes
    const provider = channelConfig?.whatsapp?.provider;
    if (provider === 'meta' || isMetaPayload(req.body)) {
      const ok = await checkMetaSignature(req, res, 'WhatsApp', async () => [
        channelConfig?.whatsapp?.credentials?.app_secret,
      ]);
      if (!ok) return;
    }

    logWhatsAppWebhook('webhook', req.body);

    // Template status/category changes are routed by WABA ID, like on the shared webhook
    const routed = [];
    for (const body of splitWhatsAppWebhook(req.body)) {
      const change = body.entry?.[0]?.changes?.[0];
      if (WHATSAPP_TEMPLATE_FIELDS.has(change?.field)) {
        await require('../services/templateService').enqueueTemplateWebhook(body.entry[0].id, change);
        continue;
      }
      routed.push({ agentId, body });
    }

    // Stored durably before answering; processed by the channel_inbound worker
    await enqueueWhatsAppWebhooks(routed, req.ip);

    // Respond to webhook quickly (within 5 seconds for Meta)
    res.status(200).json({ success: true });
  } catch (error) {
    console.error('[WhatsApp] Webhook error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
};

/**
 * WhatsApp shared webhook handler (routes by phone_number_id in payload)
 */
const handleWhatsAppSharedWebhook = async (req, res) => {
  try {
    // Meta webhook verification (GET request)
    if (req.method === 'GET') {
      const mode = req.query['hub.mode'];
      const token = req.query['hub.verify_token'];
      const challenge = req.query['hub.challenge'];

      const expectedToken = process.env.META_WEBHOOK_VERIFY_TOKEN;

      if (mode === 'subscribe' && token === expectedToken) {
        console.log('[WhatsApp] Shared webhook verified');
        return res.status(200).send(challenge);
      } else {
        return res.status(403).send('Verification failed');
      }
    }

    if (!(await checkMetaSignature(req, res, 'WhatsApp', () => sharedWebhookSecrets(req.body)))) return;

    logWhatsAppWebhook('shared webhook', req.body);

    const routed = [];
    for (const body of splitWhatsAppWebhook(req.body)) {
      const change = body.entry?.[0]?.changes?.[0];

      // Skipped without touching the database: history arrives in many chunks
      if (WHATSAPP_SYNC_FIELDS.has(change?.field)) continue;

      // Template status/category/quality updates are routed by WABA ID (entry.id)
      if (WHATSAPP_TEMPLATE_FIELDS.has(change?.field)) {
        await require('../services/templateService').enqueueTemplateWebhook(body.entry[0].id, change);
        continue;
      }

      // A failure here answers 500 so Meta retries; applying it twice does no harm
      if (change?.field === 'account_update') {
        await handleWhatsAppAccountUpdate(change.value);
        continue;
      }

      // Extract phone_number_id from the webhook payload
      const phoneNumberId = change?.value?.metadata?.phone_number_id;

      if (!phoneNumberId) {
        console.warn('[WhatsApp] Could not extract phone_number_id from webhook');
        continue;
      }

      // Look up which agent owns this WhatsApp phone number
      const agentId = await findAgentForAccount('whatsapp', 'phone_number_id', phoneNumberId);

      if (!agentId) {
        console.warn(
          `[WhatsApp] No agent configured for phone_number_id: ${phoneNumberId}`
        );
        continue;
      }

      routed.push({ agentId, body });
    }

    // Stored durably before answering. A failure answers 500 so Meta retries; the
    // webhooks already stored are deduplicated by message ID on the retry.
    await enqueueWhatsAppWebhooks(routed, req.ip);

    // Respond to webhook quickly (within 5 seconds for Meta)
    res.status(200).json({ success: true });
  } catch (error) {
    console.error('[WhatsApp] Shared webhook error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
};

/**
 * Telegram webhook handler
 */
const handleTelegramWebhook = async (req, res) => {
  try {
    const agentId = req.params.agentId;

    console.log(
      '[Telegram] Received webhook:',
      JSON.stringify(req.body, null, 2)
    );

    // Process message asynchronously
    channelOrchestrator
      .handleIncomingMessage(agentId, 'telegram', req.body, {
        ip_address: req.ip,
      })
      .then(result => {
        console.log('[Telegram] Message processed:', result.conversation_id);
      })
      .catch(error => {
        console.error('[Telegram] Error processing message:', error);
      });

    // Respond to webhook quickly
    res.status(200).json({ ok: true });
  } catch (error) {
    console.error('[Telegram] Webhook error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
};

/**
 * Email webhook handler (for services like SendGrid, Mailgun)
 */
const handleEmailWebhook = async (req, res) => {
  try {
    const agentId = req.params.agentId;

    console.log('[Email] Received webhook:', JSON.stringify(req.body, null, 2));

    // Process email asynchronously
    channelOrchestrator
      .handleIncomingMessage(agentId, 'email', req.body, {
        ip_address: req.ip,
      })
      .then(result => {
        console.log('[Email] Message processed:', result.conversation_id);
      })
      .catch(error => {
        console.error('[Email] Error processing message:', error);
      });

    // Respond to webhook
    res.status(200).json({ success: true });
  } catch (error) {
    console.error('[Email] Webhook error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
};

/**
 * Instagram webhook handler (shared endpoint — routes by recipient ID)
 */
const handleInstagramWebhook = async (req, res) => {
  try {
    // Meta webhook verification (GET request)
    if (req.method === 'GET') {
      const mode = req.query['hub.mode'];
      const token = req.query['hub.verify_token'];
      const challenge = req.query['hub.challenge'];

      const expectedToken = process.env.META_WEBHOOK_VERIFY_TOKEN;

      if (mode === 'subscribe' && token === expectedToken) {
        console.log('[Instagram] Webhook verified');
        return res.status(200).send(challenge);
      } else {
        return res.status(403).send('Verification failed');
      }
    }

    // Meta signs Instagram/Messenger webhooks with the app secret too
    if (!(await checkMetaSignature(req, res, 'Instagram'))) return;

    // Handle incoming message
    console.log(
      '[Instagram] Received webhook:',
      JSON.stringify(req.body, null, 2)
    );

    // Extract our account's ID to route to the correct agent. It's the recipient, except on
    // echoes (messages our account sent), where it's the sender.
    const entry = req.body.entry?.[0];
    let event;

    if (entry?.messaging?.[0]) {
      event = entry.messaging[0];
    } else if (entry?.changes) {
      const messageChange = entry.changes.find(
        c => c.field === 'messages' || c.field === 'message_reactions'
      );
      event = messageChange?.value;
    }

    const recipientId = event?.message?.is_echo ? event.sender?.id : event?.recipient?.id;

    if (!recipientId) {
      console.warn('[Instagram] Could not extract recipient ID from webhook');
      return res.status(200).json({ success: true });
    }

    // Look up which agent owns this Instagram account
    const agentId = await findAgentForAccount('instagram', 'page_id', recipientId);

    if (!agentId) {
      // Debug: log all instagram configs to help identify the mismatch
      const allInstagramConfigs = await ChannelConfig.find({
        'instagram.enabled': true,
      }).select('agent instagram.credentials.page_id').lean();
      console.warn(
        `[Instagram] No agent configured for recipient ID: ${recipientId}. Existing configs:`,
        JSON.stringify(allInstagramConfigs.map(c => ({
          agent: c.agent,
          page_id: c.instagram?.credentials?.page_id,
        })))
      );
      return res.status(200).json({ success: true });
    }

    // Process message asynchronously
    channelOrchestrator
      .handleIncomingMessage(agentId, 'instagram', req.body, {
        ip_address: req.ip,
      })
      .then(result => {
        if (result?.conversation_id) {
          console.log('[Instagram] Message processed:', result.conversation_id);
        }
      })
      .catch(error => {
        console.error('[Instagram] Error processing message:', error);
      });

    // Respond to webhook quickly (within 5 seconds for Meta)
    res.status(200).json({ success: true });
  } catch (error) {
    console.error('[Instagram] Webhook error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
};

/**
 * Facebook Messenger webhook handler (shared endpoint — routes by recipient ID)
 */
const handleMessengerWebhook = async (req, res) => {
  try {
    // Meta webhook verification (GET request)
    if (req.method === 'GET') {
      const mode = req.query['hub.mode'];
      const token = req.query['hub.verify_token'];
      const challenge = req.query['hub.challenge'];

      const expectedToken = process.env.META_WEBHOOK_VERIFY_TOKEN;

      if (mode === 'subscribe' && token === expectedToken) {
        console.log('[Messenger] Webhook verified');
        return res.status(200).send(challenge);
      } else {
        return res.status(403).send('Verification failed');
      }
    }

    // Meta signs Instagram/Messenger webhooks with the app secret too
    if (!(await checkMetaSignature(req, res, 'Messenger'))) return;

    // Handle incoming message
    console.log(
      '[Messenger] Received webhook:',
      JSON.stringify(req.body, null, 2)
    );

    // Extract the Page ID to route to the correct agent. It's the recipient, except on
    // echoes (messages the Page sent), where it's the sender.
    const entry = req.body.entry?.[0];
    const messaging = entry?.messaging?.[0];
    const recipientId = messaging?.message?.is_echo ? messaging.sender?.id : messaging?.recipient?.id;

    if (!recipientId) {
      console.warn('[Messenger] Could not extract recipient ID from webhook');
      return res.status(200).json({ success: true });
    }

    // Look up which agent owns this Facebook Page
    const agentId = await findAgentForAccount('messenger', 'page_id', recipientId);

    if (!agentId) {
      console.warn(
        `[Messenger] No agent configured for page ID: ${recipientId}`
      );
      return res.status(200).json({ success: true });
    }

    // Process message asynchronously
    channelOrchestrator
      .handleIncomingMessage(agentId, 'messenger', req.body, {
        ip_address: req.ip,
      })
      .then(result => {
        if (result?.conversation_id) {
          console.log('[Messenger] Message processed:', result.conversation_id);
        }
      })
      .catch(error => {
        console.error('[Messenger] Error processing message:', error);
      });

    // Respond to webhook quickly (within 5 seconds for Meta)
    res.status(200).json({ success: true });
  } catch (error) {
    console.error('[Messenger] Webhook error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
};

// ===== CHANNEL CONFIGURATION =====

/**
 * Get channel configuration for an agent
 */
const getChannelConfig = async (req, res) => {
  try {
    const { agentId, orgId, projectId } = req.params;

    // Verify agent exists and belongs to org/project
    const agent = await Agent.findOne({
      _id: agentId,
      organization: orgId,
      project: projectId,
    });

    if (!agent) {
      return res.status(404).json({ error: 'Agent not found' });
    }

    let channelConfig = await ChannelConfig.findOne({ agent: agentId });

    if (!channelConfig) {
      // Return default empty config
      return res.json({
        agent: agentId,
        whatsapp: { enabled: false, welcome_message: { enabled: false }, ignored_contacts: [] },
        telegram: { enabled: false },
        email: { enabled: false },
        instagram: { enabled: false },
        messenger: { enabled: false },
        website: { enabled: true },
      });
    }

    res.json(channelConfig);
  } catch (error) {
    console.error('Get channel config error:', error);
    res.status(500).json({ error: 'Failed to fetch channel configuration' });
  }
};

/**
 * Update channel configuration for an agent
 */
const updateChannelConfig = async (req, res) => {
  try {
    const { agentId, orgId, projectId } = req.params;
    const updates = req.body;

    // Verify agent exists and belongs to org/project
    const agent = await Agent.findOne({
      _id: agentId,
      organization: orgId,
      project: projectId,
    });

    if (!agent) {
      return res.status(404).json({ error: 'Agent not found' });
    }

    let channelConfig = await ChannelConfig.findOne({ agent: agentId });

    if (!channelConfig) {
      // Create new config
      channelConfig = new ChannelConfig({
        agent: agentId,
        organization: orgId,
        project: projectId,
      });
    }

    // Update WhatsApp config
    if (updates.whatsapp) {
      // Validate contact settings first, so an invalid value leaves the config untouched
      let welcomeMessage;
      let ignoredContacts;
      try {
        if (updates.whatsapp.welcome_message !== undefined) {
          welcomeMessage = mergeWelcomeMessage(
            channelConfig.whatsapp?.welcome_message,
            updates.whatsapp.welcome_message
          );
        }
        if (updates.whatsapp.ignored_contacts !== undefined) {
          ignoredContacts = parseIgnoredContacts(updates.whatsapp.ignored_contacts);
        }
      } catch (error) {
        if (error instanceof WhatsAppSettingsError) {
          return res.status(400).json({
            error: error.message,
            code: 'INVALID_WHATSAPP_SETTINGS',
            field: `whatsapp.${error.field}`,
          });
        }
        throw error;
      }

      // Initialize credentials object if it doesn't exist
      if (!channelConfig.whatsapp) {
        channelConfig.whatsapp = { credentials: {} };
      }
      if (!channelConfig.whatsapp.credentials) {
        channelConfig.whatsapp.credentials = {};
      }

      // Handle credentials that might be at top level or nested
      const incomingCreds = updates.whatsapp.credentials || updates.whatsapp;

      // Encrypt and move credentials to the credentials object
      if (incomingCreds.account_sid) {
        channelConfig.whatsapp.credentials.account_sid =
          incomingCreds.account_sid;
      }

      if (incomingCreds.auth_token) {
        // Only encrypt if it's NOT already encrypted (check for U2FsdGVkX1 prefix from CryptoJS)
        if (!incomingCreds.auth_token.startsWith('U2FsdGVkX1')) {
          channelConfig.whatsapp.credentials.auth_token = encryption.encrypt(
            incomingCreds.auth_token
          );
        } else {
          channelConfig.whatsapp.credentials.auth_token =
            incomingCreds.auth_token;
        }
      }

      if (incomingCreds.access_token) {
        if (!incomingCreds.access_token.startsWith('U2FsdGVkX1')) {
          channelConfig.whatsapp.credentials.access_token = encryption.encrypt(
            incomingCreds.access_token
          );
        } else {
          channelConfig.whatsapp.credentials.access_token =
            incomingCreds.access_token;
        }
      }

      if (incomingCreds.api_key) {
        if (!incomingCreds.api_key.startsWith('U2FsdGVkX1')) {
          channelConfig.whatsapp.credentials.api_key = encryption.encrypt(
            incomingCreds.api_key
          );
        } else {
          channelConfig.whatsapp.credentials.api_key = incomingCreds.api_key;
        }
      }

      // Meta app secret for webhook signature verification (customer-owned Meta app)
      if (incomingCreds.app_secret) {
        channelConfig.whatsapp.credentials.app_secret = encryption.isEncrypted(incomingCreds.app_secret)
          ? incomingCreds.app_secret
          : encryption.encrypt(incomingCreds.app_secret);
      }

      if (incomingCreds.phone_number_id) {
        channelConfig.whatsapp.credentials.phone_number_id =
          incomingCreds.phone_number_id;
      }

      if (incomingCreds.business_account_id) {
        channelConfig.whatsapp.credentials.business_account_id =
          incomingCreds.business_account_id;
      }

      if (incomingCreds.waba_id) {
        channelConfig.whatsapp.credentials.waba_id =
          incomingCreds.waba_id;
      }

      // Copy other non-credential fields
      if (updates.whatsapp.enabled !== undefined) {
        channelConfig.whatsapp.enabled = updates.whatsapp.enabled;
      }
      if (channelConfig.whatsapp.enabled) {
        channelConfig.whatsapp.disconnection = undefined;
      }
      if (updates.whatsapp.provider) {
        channelConfig.whatsapp.provider = updates.whatsapp.provider;
      }
      if (updates.whatsapp.phone_number) {
        channelConfig.whatsapp.phone_number = updates.whatsapp.phone_number;
      }
      if (updates.whatsapp.verify_token) {
        channelConfig.whatsapp.verify_token = updates.whatsapp.verify_token;
      }
      if (updates.whatsapp.webhook_url) {
        channelConfig.whatsapp.webhook_url = updates.whatsapp.webhook_url;
      }
      if (welcomeMessage) {
        channelConfig.whatsapp.welcome_message = welcomeMessage;
      }
      // The client sends the full list each time; it replaces the stored one
      if (ignoredContacts) {
        channelConfig.whatsapp.ignored_contacts = ignoredContacts;
      }
    }

    // Update Telegram config
    if (updates.telegram) {
      channelConfig.telegram = {
        ...channelConfig.telegram,
        ...updates.telegram,
      };

      // Encrypt bot token
      if (
        updates.telegram.bot_token &&
        !updates.telegram.bot_token.startsWith('encrypted:')
      ) {
        channelConfig.telegram.bot_token = encryption.encrypt(
          updates.telegram.bot_token
        );
      }
    }

    // Update Email config
    if (updates.email) {
      channelConfig.email = {
        ...channelConfig.email,
        ...updates.email,
      };

      // Encrypt email credentials
      if (updates.email.smtp_config?.password) {
        if (!updates.email.smtp_config.password.startsWith('encrypted:')) {
          channelConfig.email.smtp_config.password = encryption.encrypt(
            updates.email.smtp_config.password
          );
        }
      }

      if (updates.email.imap_config?.password) {
        if (!updates.email.imap_config.password.startsWith('encrypted:')) {
          channelConfig.email.imap_config.password = encryption.encrypt(
            updates.email.imap_config.password
          );
        }
      }

      // Encrypt API keys
      if (updates.email.api_keys) {
        const apiKeys = updates.email.api_keys;
        Object.keys(apiKeys).forEach(key => {
          if (apiKeys[key] && !apiKeys[key].startsWith('encrypted:')) {
            channelConfig.email.api_keys[key] = encryption.encrypt(
              apiKeys[key]
            );
          }
        });
      }
    }

    // Update Instagram config
    if (updates.instagram) {
      if (!channelConfig.instagram) {
        channelConfig.instagram = { credentials: {} };
      }
      if (!channelConfig.instagram.credentials) {
        channelConfig.instagram.credentials = {};
      }

      const incomingCreds = updates.instagram.credentials || updates.instagram;

      if (incomingCreds.page_id) {
        channelConfig.instagram.credentials.page_id = incomingCreds.page_id;
      }

      if (incomingCreds.access_token) {
        if (!incomingCreds.access_token.startsWith('U2FsdGVkX1')) {
          channelConfig.instagram.credentials.access_token = encryption.encrypt(
            incomingCreds.access_token
          );
        } else {
          channelConfig.instagram.credentials.access_token =
            incomingCreds.access_token;
        }
      }

      if (incomingCreds.app_secret) {
        if (!incomingCreds.app_secret.startsWith('U2FsdGVkX1')) {
          channelConfig.instagram.credentials.app_secret = encryption.encrypt(
            incomingCreds.app_secret
          );
        } else {
          channelConfig.instagram.credentials.app_secret =
            incomingCreds.app_secret;
        }
      }

      if (updates.instagram.enabled !== undefined) {
        channelConfig.instagram.enabled = updates.instagram.enabled;
      }
      if (updates.instagram.verify_token) {
        channelConfig.instagram.verify_token = updates.instagram.verify_token;
      }
      if (updates.instagram.webhook_url) {
        channelConfig.instagram.webhook_url = updates.instagram.webhook_url;
      }
      if (updates.instagram.settings) {
        channelConfig.instagram.settings = {
          ...channelConfig.instagram.settings,
          ...updates.instagram.settings,
        };
      }
    }

    // Update Messenger config
    if (updates.messenger) {
      if (!channelConfig.messenger) {
        channelConfig.messenger = { credentials: {} };
      }
      if (!channelConfig.messenger.credentials) {
        channelConfig.messenger.credentials = {};
      }

      const incomingCreds = updates.messenger.credentials || updates.messenger;

      if (incomingCreds.page_id) {
        channelConfig.messenger.credentials.page_id = incomingCreds.page_id;
      }

      if (incomingCreds.access_token) {
        if (!incomingCreds.access_token.startsWith('U2FsdGVkX1')) {
          channelConfig.messenger.credentials.access_token = encryption.encrypt(
            incomingCreds.access_token
          );
        } else {
          channelConfig.messenger.credentials.access_token =
            incomingCreds.access_token;
        }
      }

      if (incomingCreds.app_secret) {
        if (!incomingCreds.app_secret.startsWith('U2FsdGVkX1')) {
          channelConfig.messenger.credentials.app_secret = encryption.encrypt(
            incomingCreds.app_secret
          );
        } else {
          channelConfig.messenger.credentials.app_secret =
            incomingCreds.app_secret;
        }
      }

      if (updates.messenger.enabled !== undefined) {
        channelConfig.messenger.enabled = updates.messenger.enabled;
      }
      if (updates.messenger.verify_token) {
        channelConfig.messenger.verify_token = updates.messenger.verify_token;
      }
      if (updates.messenger.webhook_url) {
        channelConfig.messenger.webhook_url = updates.messenger.webhook_url;
      }
      if (updates.messenger.settings) {
        channelConfig.messenger.settings = {
          ...channelConfig.messenger.settings,
          ...updates.messenger.settings,
        };
      }
    }

    // Update Website config
    if (updates.website) {
      channelConfig.website = {
        ...channelConfig.website,
        ...updates.website,
      };
    }

    // Update global settings
    if (updates.global_settings) {
      channelConfig.global_settings = {
        ...channelConfig.global_settings,
        ...updates.global_settings,
      };
    }

    // Shared webhooks route by account ID, so an account can only be connected to one
    // agent. Reject rather than silently taking it over — it must be disconnected (or its
    // agent deleted) first.
    for (const { channel, key } of SHARED_WEBHOOK_ACCOUNTS) {
      const accountId = channelConfig[channel]?.credentials?.[key];
      if (!updates[channel] || !channelConfig[channel]?.enabled || !accountId) continue;

      const [existing] = await findConfigsForAccount(channel, key, accountId, agentId);
      if (existing) {
        // Only name the other agent when it's in the caller's own organization
        const sameOrg = String(existing.organization) === String(orgId);
        return res.status(409).json({
          error: `This ${channel} account is already connected to another agent. Disconnect it there first.`,
          code: 'CHANNEL_ACCOUNT_IN_USE',
          channel,
          ...(sameOrg && {
            connected_agent: { id: existing.agent, name: existing.agent_name },
          }),
        });
      }
    }

    await channelConfig.save();

    // Clear orchestrator cache to reload with new config
    channelOrchestrator.clearAgentCache(agentId);

    res.json({
      message: 'Channel configuration updated successfully',
      config: channelConfig,
    });
  } catch (error) {
    console.error('Update channel config error:', error);
    res.status(500).json({ error: 'Failed to update channel configuration' });
  }
};

/**
 * Test channel connection
 */
const testChannelConnection = async (req, res) => {
  try {
    const { agentId, orgId, projectId, channel } = req.params;

    // Verify agent exists
    const agent = await Agent.findOne({
      _id: agentId,
      organization: orgId,
      project: projectId,
    });

    if (!agent) {
      return res.status(404).json({ error: 'Agent not found' });
    }

    const result = await channelOrchestrator.testChannelConnection(
      agentId,
      channel
    );

    res.json(result);
  } catch (error) {
    console.error('Test channel connection error:', error);
    res.status(500).json({
      success: false,
      error: error.message || 'Failed to test channel connection',
    });
  }
};

/**
 * Setup Telegram webhook
 */
const setupTelegramWebhook = async (req, res) => {
  try {
    const { agentId, orgId, projectId } = req.params;
    const { webhook_url } = req.body;

    if (!webhook_url) {
      return res.status(400).json({ error: 'webhook_url is required' });
    }

    // Verify agent exists
    const agent = await Agent.findOne({
      _id: agentId,
      organization: orgId,
      project: projectId,
    });

    if (!agent) {
      return res.status(404).json({ error: 'Agent not found' });
    }

    // Initialize channels
    await channelOrchestrator.initializeChannelsForAgent(agentId);

    // Get Telegram service
    const telegramService = channelOrchestrator.getChannelService(
      agentId,
      'telegram'
    );

    if (!telegramService) {
      return res
        .status(400)
        .json({ error: 'Telegram channel not configured or not enabled' });
    }

    // Setup webhook
    const result = await telegramService.setupWebhook(webhook_url, {
      dropPendingUpdates: req.body.drop_pending_updates || false,
    });

    // Update webhook URL in config
    const channelConfig = await ChannelConfig.findOne({ agent: agentId });
    if (channelConfig) {
      channelConfig.telegram.webhook_url = webhook_url;
      await channelConfig.save();
    }

    res.json({
      success: true,
      message: 'Telegram webhook configured successfully',
      ...result,
    });
  } catch (error) {
    console.error('Setup Telegram webhook error:', error);
    res.status(500).json({
      success: false,
      error: error.message || 'Failed to setup Telegram webhook',
    });
  }
};

/**
 * Get Telegram webhook info
 */
const getTelegramWebhookInfo = async (req, res) => {
  try {
    const { agentId, orgId, projectId } = req.params;

    // Verify agent exists
    const agent = await Agent.findOne({
      _id: agentId,
      organization: orgId,
      project: projectId,
    });

    if (!agent) {
      return res.status(404).json({ error: 'Agent not found' });
    }

    // Initialize channels
    await channelOrchestrator.initializeChannelsForAgent(agentId);

    // Get Telegram service
    const telegramService = channelOrchestrator.getChannelService(
      agentId,
      'telegram'
    );

    if (!telegramService) {
      return res
        .status(400)
        .json({ error: 'Telegram channel not configured or not enabled' });
    }

    const webhookInfo = await telegramService.getWebhookInfo();

    res.json({
      success: true,
      webhook_info: webhookInfo,
    });
  } catch (error) {
    console.error('Get Telegram webhook info error:', error);
    res.status(500).json({
      success: false,
      error: error.message || 'Failed to get Telegram webhook info',
    });
  }
};

/**
 * Get enabled channels for an agent
 */
const getEnabledChannels = async (req, res) => {
  try {
    const { agentId, orgId, projectId } = req.params;

    // Verify agent exists
    const agent = await Agent.findOne({
      _id: agentId,
      organization: orgId,
      project: projectId,
    });

    if (!agent) {
      return res.status(404).json({ error: 'Agent not found' });
    }

    // Initialize channels
    const result =
      await channelOrchestrator.initializeChannelsForAgent(agentId);

    res.json({
      agent_id: agentId,
      enabled_channels: result.enabled || [],
    });
  } catch (error) {
    console.error('Get enabled channels error:', error);
    res.status(500).json({ error: 'Failed to fetch enabled channels' });
  }
};

module.exports = {
  // Webhooks
  handleWhatsAppWebhook,
  handleWhatsAppSharedWebhook,
  handleTelegramWebhook,
  handleEmailWebhook,
  handleInstagramWebhook,
  handleMessengerWebhook,

  // Configuration
  getChannelConfig,
  updateChannelConfig,
  testChannelConnection,

  // Telegram specific
  setupTelegramWebhook,
  getTelegramWebhookInfo,

  // Utility
  getEnabledChannels,
};
