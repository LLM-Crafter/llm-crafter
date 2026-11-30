/**
 * WhatsApp Channel Service
 * Supports Twilio and Meta Cloud API
 */

const BaseChannelService = require('./baseChannelService');
const axios = require('axios');
const crypto = require('crypto');
const encryption = require('../../utils/encryption');

class WhatsAppService extends BaseChannelService {
  constructor(channelConfig) {
    super(channelConfig, 'whatsapp');
    this.whatsappConfig = this.config;
  }

  /**
   * Helper method to safely decrypt credentials
   * Only decrypts if the data is actually encrypted
   */
  safeDecrypt(data) {
    if (!data) return data;
    return encryption.isEncrypted(data) ? encryption.decrypt(data) : data;
  }

  /**
   * Send a text message via WhatsApp
   */
  async sendMessage(recipient, message, options = {}) {
    try {
      if (!this.isEnabled()) {
        throw new Error('WhatsApp channel is not enabled');
      }

      const formattedMessage = this.formatMessage(message, options);

      if (this.whatsappConfig.provider === 'twilio') {
        return await this.sendViaTwilio(recipient, formattedMessage, options);
      } else if (this.whatsappConfig.provider === 'meta') {
        return await this.sendViaMetaAPI(recipient, formattedMessage, options);
      } else if (this.whatsappConfig.provider === '360dialog') {
        return await this.sendVia360Dialog(
          recipient,
          formattedMessage,
          options
        );
      } else {
        throw new Error(
          `Unsupported WhatsApp provider: ${this.whatsappConfig.provider}`
        );
      }
    } catch (error) {
      this.handleError(error, 'sendMessage');
    }
  }

  /**
   * Send message via Twilio
   */
  async sendViaTwilio(to, message, options) {
    const url = `https://api.twilio.com/2010-04-01/Accounts/${this.whatsappConfig.credentials.account_sid}/Messages.json`;

    // Decrypt auth token if needed
    const authToken = this.safeDecrypt(
      this.whatsappConfig.credentials?.auth_token
    );

    if (!authToken) {
      throw new Error('Twilio auth token is missing or could not be decrypted');
    }

    const response = await axios.post(
      url,
      new URLSearchParams({
        From: `whatsapp:${this.whatsappConfig.phone_number}`,
        To: `whatsapp:${to}`,
        Body: message,
      }),
      {
        auth: {
          username: this.whatsappConfig.credentials.account_sid,
          password: authToken,
        },
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
        },
      }
    );

    this.log('Message sent via Twilio', { to, messageId: response.data.sid });
    return {
      success: true,
      message_id: response.data.sid,
      provider: 'twilio',
    };
  }

  /**
   * Send message via Meta Cloud API
   */
  async sendViaMetaAPI(to, message, options = {}) {
    const phoneNumberId = this.whatsappConfig.credentials.phone_number_id;
    const url = `https://graph.facebook.com/v25.0/${phoneNumberId}/messages`;

    // Decrypt access token if needed
    const accessToken = this.safeDecrypt(
      this.whatsappConfig.credentials.access_token
    );

    const response = await axios.post(
      url,
      {
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: to,
        type: 'text',
        text: {
          preview_url: true,
          body: message,
        },
        ...this.callbackField(options),
      },
      {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
      }
    );

    this.log('Message sent via Meta API', {
      to,
      messageId: response.data.messages[0].id,
    });
    return {
      success: true,
      message_id: response.data.messages[0].id,
      provider: 'meta',
    };
  }

  /**
   * Send a pre-approved template message via Meta Cloud API.
   * Used when the 24-hour messaging window has expired.
   *
   * @param {string} to - Recipient phone number
   * @param {string} templateName - Meta-registered template name
   * @param {string} languageCode - Template language (e.g. "en", "pt_BR")
   * @param {Array} components - Optional template components with parameters
   *   e.g. [{ type: "body", parameters: [{ type: "text", text: "value" }] }]
   */
  async sendTemplateViaMetaAPI(to, templateName, languageCode, components = [], options = {}) {
    const phoneNumberId = this.whatsappConfig.credentials.phone_number_id;
    const url = `https://graph.facebook.com/v25.0/${phoneNumberId}/messages`;

    const accessToken = this.safeDecrypt(
      this.whatsappConfig.credentials.access_token
    );

    const payload = {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: to,
      type: 'template',
      template: {
        name: templateName,
        language: { code: languageCode },
      },
    };

    if (components.length > 0) {
      payload.template.components = components;
    }
    Object.assign(payload, this.callbackField(options));

    const response = await axios.post(url, payload, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
    });

    this.log('Template message sent via Meta API', {
      to,
      template: templateName,
      language: languageCode,
      messageId: response.data.messages[0].id,
    });

    return {
      success: true,
      message_id: response.data.messages[0].id,
      provider: 'meta',
    };
  }

  /**
   * Send message via 360Dialog
   */
  async sendVia360Dialog(to, message, options) {
    const url = 'https://waba.360dialog.io/v1/messages';

    // Decrypt API key if needed
    const apiKey = this.safeDecrypt(this.whatsappConfig.credentials.api_key);

    const response = await axios.post(
      url,
      {
        to: to,
        type: 'text',
        text: {
          body: message,
        },
      },
      {
        headers: {
          'D360-API-KEY': apiKey,
          'Content-Type': 'application/json',
        },
      }
    );

    this.log('Message sent via 360Dialog', {
      to,
      messageId: response.data.messages[0].id,
    });
    return {
      success: true,
      message_id: response.data.messages[0].id,
      provider: '360dialog',
    };
  }

  /**
   * Send media message
   */
  async sendMediaMessage(recipient, media, options = {}) {
    try {
      if (this.whatsappConfig.provider === 'meta') {
        return await this.sendMediaViaMetaAPI(recipient, media, options);
      } else if (this.whatsappConfig.provider === 'twilio') {
        return await this.sendMediaViaTwilio(recipient, media, options);
      } else {
        throw new Error('Media not supported for this provider yet');
      }
    } catch (error) {
      this.handleError(error, 'sendMediaMessage');
    }
  }

  /**
   * Send media via Meta API
   */
  async sendMediaViaMetaAPI(to, media, options) {
    const phoneNumberId = this.whatsappConfig.credentials.phone_number_id;
    const url = `https://graph.facebook.com/v25.0/${phoneNumberId}/messages`;

    const accessToken = this.safeDecrypt(
      this.whatsappConfig.credentials.access_token
    );

    const payload = {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: to,
      type: media.type, // 'image', 'video', 'document', 'audio'
      [media.type]: {
        link: media.url,
      },
    };

    // Add caption if provided
    if (media.caption && ['image', 'video', 'document'].includes(media.type)) {
      payload[media.type].caption = media.caption;
    }
    if (media.filename && media.type === 'document') {
      payload.document.filename = media.filename;
    }
    Object.assign(payload, this.callbackField(options));

    const response = await axios.post(url, payload, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
    });

    this.log('Media sent via Meta API', {
      to,
      type: media.type,
      messageId: response.data.messages[0].id,
    });
    return {
      success: true,
      message_id: response.data.messages[0].id,
      provider: 'meta',
    };
  }

  /**
   * Send media via Twilio
   */
  async sendMediaViaTwilio(to, media, options) {
    const url = `https://api.twilio.com/2010-04-01/Accounts/${this.whatsappConfig.credentials.account_sid}/Messages.json`;

    const authToken = this.safeDecrypt(
      this.whatsappConfig.credentials.auth_token
    );

    const params = {
      From: `whatsapp:${this.whatsappConfig.phone_number}`,
      To: `whatsapp:${to}`,
      MediaUrl: media.url,
    };

    if (media.caption) {
      params.Body = media.caption;
    }

    const response = await axios.post(url, new URLSearchParams(params), {
      auth: {
        username: this.whatsappConfig.credentials.account_sid,
        password: authToken,
      },
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
    });

    this.log('Media sent via Twilio', { to, messageId: response.data.sid });
    return {
      success: true,
      message_id: response.data.sid,
      provider: 'twilio',
    };
  }

  /**
   * Send a rich message from a transformer webhook response.
   *
   * Supports two types:
   *
   * type: "card" — Interactive reply-button message (single item)
   * {
   *   type: "card",
   *   title: "2024 BMW X5",
   *   body: "€62,990 · 12,400 km · Diesel",
   *   footer: "Certified pre-owned",
   *   image_url: "https://cdn.example.com/car.jpg",
   *   actions: [
   *     { type: "reply", label: "Test Drive", payload: "test_drive:BMW-X5" },
   *     { type: "url", label: "View Details", url: "https://..." }
   *   ]
   * }
   *
   * type: "list" — Interactive list message (multiple selectable rows)
   * {
   *   type: "list",
   *   title: "Header text",
   *   body: "Pick a car:",
   *   footer: "Prices may vary",
   *   button_label: "View Cars",
   *   sections: [
   *     {
   *       title: "SUVs",
   *       rows: [
   *         { id: "BMW-X5", title: "2024 BMW X5", description: "€62,990" },
   *         { id: "AUDI-Q5", title: "2023 Audi Q5", description: "€48,500" }
   *       ]
   *     }
   *   ]
   * }
   */
  async sendRichCard(to, card, options = {}) {
    if (this.whatsappConfig.provider === 'meta') {
      return this._sendRichCardMeta(to, card, options);
    } else if (this.whatsappConfig.provider === 'twilio') {
      return this._sendRichCardTwilio(to, card);
    }
    throw new Error(`Rich cards not supported for provider: ${this.whatsappConfig.provider}`);
  }

  /**
   * Send rich card via Meta Cloud API.
   * Dispatches to the correct interactive message type.
   */
  async _sendRichCardMeta(to, card, options = {}) {
    if (card.type === 'list') {
      return this._sendListMessageMeta(to, card, options);
    }
    return this._sendCardMessageMeta(to, card, options);
  }

  /** biz_opaque_callback_data: echoed back by Meta on the status webhooks of the message. */
  callbackField(options = {}) {
    return options.callbackData ? { biz_opaque_callback_data: String(options.callbackData).slice(0, 512) } : {};
  }

  /**
   * Send an interactive reply-button message via Meta Cloud API.
   * - Image header (if image_url provided)
   * - Body text (required by WhatsApp)
   * - Up to 3 reply buttons
   * - URL actions sent as a follow-up text (WhatsApp doesn't support URL buttons
   * - URL action → cta_url interactive message (image header + clickable button)
   * - Reply actions → button interactive message (up to 3 reply buttons)
   * - Both → cta_url first, then reply buttons as a second message
   * - Multiple URL actions → first as cta_url, rest as plain text links
   */
  async _sendCardMessageMeta(to, card, options = {}) {
    const phoneNumberId = this.whatsappConfig.credentials.phone_number_id;
    const url = `https://graph.facebook.com/v25.0/${phoneNumberId}/messages`;
    const accessToken = this.safeDecrypt(this.whatsappConfig.credentials.access_token);
    const headers = {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    };

    const results = [];
    const replyActions = (card.actions || []).filter(a => a.type === 'reply').slice(0, 3);
    const urlActions = (card.actions || []).filter(a => a.type === 'url' && a.url);
    const bodyText = [card.body, card.subtitle].filter(Boolean).join('\n') || card.title || 'Details';

    // 1. CTA URL message: image header + body + clickable URL button
    if (urlActions.length > 0) {
      const primaryUrl = urlActions[0];
      const interactive = {
        type: 'cta_url',
        body: { text: bodyText },
        action: {
          name: 'cta_url',
          parameters: {
            display_text: (primaryUrl.label || 'View').substring(0, 20),
            url: primaryUrl.url,
          },
        },
      };

      // Image header (cta_url supports image, video, document, text headers)
      if (card.image_url) {
        interactive.header = {
          type: 'image',
          image: { link: card.image_url },
        };
      } else if (card.title) {
        interactive.header = {
          type: 'text',
          text: card.title,
        };
      }

      if (card.footer) {
        interactive.footer = { text: card.footer };
      }

      const payload = {
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to,
        type: 'interactive',
        interactive,
      };

      const res = await axios.post(url, payload, { headers });
      results.push({
        success: true,
        message_id: res.data.messages[0].id,
        type: 'cta_url',
      });

      // Additional URL actions beyond the first → plain text with links
      if (urlActions.length > 1) {
        const extraLinks = urlActions.slice(1).map(a => `${a.label}: ${a.url}`).join('\n');
        const linkPayload = {
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          to,
          type: 'text',
          text: { preview_url: true, body: extraLinks },
        };
        const linkRes = await axios.post(url, linkPayload, { headers });
        results.push({
          success: true,
          message_id: linkRes.data.messages[0].id,
          type: 'link',
        });
      }
    }

    // 2. Reply buttons (if any)
    if (replyActions.length > 0) {
      const interactive = {
        type: 'button',
        body: { text: replyActions.length > 0 && results.length > 0
          ? 'Choose an option:'
          : bodyText },
        action: {
          buttons: replyActions.map((a, i) => ({
            type: 'reply',
            reply: {
              id: a.payload || `btn_${i}`,
              title: (a.label || 'Option').substring(0, 20),
            },
          })),
        },
      };

      // Only add image header if we didn't already send a cta_url with the image
      if (results.length === 0) {
        if (card.image_url) {
          interactive.header = {
            type: 'image',
            image: { link: card.image_url },
          };
        } else if (card.title) {
          interactive.header = {
            type: 'text',
            text: card.title,
          };
        }
        if (card.footer) {
          interactive.footer = { text: card.footer };
        }
      }

      const payload = {
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to,
        type: 'interactive',
        interactive,
        ...this.callbackField(options),
      };

      const res = await axios.post(url, payload, { headers });
      results.push({
        success: true,
        message_id: res.data.messages[0].id,
        type: 'interactive_button',
      });
    }

    // 3. If no actions at all but there's an image, send as image with caption
    if (results.length === 0 && card.image_url) {
      const caption = [card.title, bodyText].filter(Boolean).join('\n');
      const imagePayload = {
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to,
        type: 'image',
        image: {
          link: card.image_url,
          caption: caption || undefined,
        },
      };

      const res = await axios.post(url, imagePayload, { headers });
      results.push({
        success: true,
        message_id: res.data.messages[0].id,
        type: 'image',
      });
    }

    // Fallback if nothing was sent
    if (results.length === 0) {
      const fallbackText = [card.title, card.subtitle, card.body].filter(Boolean).join('\n');
      return this.sendViaMetaAPI(to, fallbackText || 'Card');
    }

    return { success: true, results, provider: 'meta' };
  }

  /**
   * Send an interactive list message via Meta Cloud API.
   * - Text header (optional)
   * - Body text (required)
   * - Footer (optional)
   * - Action button that opens a list of selectable rows in sections
   *
   * Note: List messages do NOT support image headers — only text.
   */
  async _sendListMessageMeta(to, card, options = {}) {
    // Meta rejects lists with more than 10 rows in total (across sections)
    const totalRows = (card.sections || []).reduce((n, s) => n + (s.rows || []).length, 0);
    if (totalRows > 10) {
      const error = new Error(`List messages allow at most 10 rows (got ${totalRows})`);
      error.code = 'META_LIMIT_EXCEEDED';
      error.permanent = true;
      throw error;
    }
    const phoneNumberId = this.whatsappConfig.credentials.phone_number_id;
    const url = `https://graph.facebook.com/v25.0/${phoneNumberId}/messages`;
    const accessToken = this.safeDecrypt(this.whatsappConfig.credentials.access_token);
    const headers = {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    };

    const interactive = {
      type: 'list',
      body: { text: card.body || 'Choose an option:' },
      action: {
        button: (card.button_label || 'View options').substring(0, 20),
        sections: (card.sections || []).map(section => ({
          title: section.title ? section.title.substring(0, 24) : undefined,
          rows: (section.rows || []).map(row => ({
            id: String(row.id).substring(0, 200),
            title: (row.title || '').substring(0, 24),
            description: row.description ? row.description.substring(0, 72) : undefined,
          })),
        })),
      },
    };

    if (card.title) {
      interactive.header = { type: 'text', text: card.title };
    }

    if (card.footer) {
      interactive.footer = { text: card.footer };
    }

    const payload = {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to,
      type: 'interactive',
      interactive,
      ...this.callbackField(options),
    };

    const res = await axios.post(url, payload, { headers });

    this.log('List message sent via Meta API', { to, messageId: res.data.messages[0].id });

    return {
      success: true,
      message_id: res.data.messages[0].id,
      type: 'interactive_list',
      provider: 'meta',
    };
  }

  /**
   * Send a channel-neutral flow message (services/flow): text, media, buttons or list.
   * Limits are checked first (metaLimits) so Meta never silently truncates a title.
   * Buttons and lists go out through sendRichCard / _sendCardMessageMeta / _sendListMessageMeta.
   * @param {string} to
   * @param {Object} message
   * @param {Object} [options] - { callbackData }
   */
  async sendFlowMessage(to, message, options = {}) {
    const { assertMessage } = require('../flow/metaLimits');
    assertMessage(message);
    switch (message.type) {
      case 'text':
        return this.sendMessage(to, message.text, options);
      case 'media':
        return this.sendMediaMessage(
          to,
          { type: message.media_type || 'image', url: message.url, caption: message.caption, filename: message.filename },
          options
        );
      case 'buttons':
        return this.sendRichCard(
          to,
          {
            type: 'card',
            title: message.header,
            body: message.body,
            footer: message.footer,
            image_url: message.image_url,
            actions: message.buttons.map(b => ({ type: 'reply', label: b.title, payload: b.id })),
          },
          options
        );
      case 'list':
        return this.sendRichCard(
          to,
          {
            type: 'list',
            title: message.header,
            body: message.body,
            footer: message.footer,
            button_label: message.button_label,
            sections: message.sections,
          },
          options
        );
      default:
        throw new Error(`Unknown flow message type ${message.type}`);
    }
  }

  /**
   * Send the channel's welcome message: an image (with the text as caption, if any) or,
   * without an image, a text message.
   * @param {string} to - Recipient phone number
   * @param {{image_url: string|null, text: string|null}} welcome
   */
  async sendWelcomeMessage(to, welcome) {
    if (welcome.image_url) {
      return this.sendMediaMessage(to, {
        type: 'image',
        url: welcome.image_url,
        caption: welcome.text || undefined,
      });
    }
    return this.sendMessage(to, welcome.text);
  }

  /**
   * Send rich card via Twilio.
   * Twilio WhatsApp supports media messages with captions.
   * List messages are rendered as numbered text (Twilio doesn't have a list API).
   */
  async _sendRichCardTwilio(to, card) {
    if (card.type === 'list') {
      return this._sendListMessageTwilio(to, card);
    }

    const results = [];

    // Image with caption
    if (card.image_url) {
      const caption = [card.title, card.subtitle, card.body].filter(Boolean).join('\n');
      const result = await this.sendMediaViaTwilio(to, {
        url: card.image_url,
        caption: caption || undefined,
      });
      results.push(result);
    }

    // URL actions as text
    const urlActions = (card.actions || []).filter(a => a.type === 'url' && a.url);
    if (urlActions.length > 0) {
      const linkLines = urlActions.map(a => `${a.label}: ${a.url}`).join('\n');
      const result = await this.sendViaTwilio(to, linkLines);
      results.push(result);
    }

    if (results.length === 0) {
      const fallbackText = [card.title, card.subtitle, card.body].filter(Boolean).join('\n');
      return this.sendViaTwilio(to, fallbackText || 'Card');
    }

    return { success: true, results, provider: 'twilio' };
  }

  /**
   * Send a list-style message via Twilio (plain text fallback).
   */
  async _sendListMessageTwilio(to, card) {
    const lines = [];
    if (card.title) lines.push(`*${card.title}*`);
    if (card.body) lines.push(card.body);
    lines.push('');

    for (const section of card.sections || []) {
      if (section.title) lines.push(`*${section.title}*`);
      for (const row of section.rows || []) {
        const desc = row.description ? ` — ${row.description}` : '';
        lines.push(`• ${row.title}${desc}`);
      }
      lines.push('');
    }

    if (card.footer) lines.push(`_${card.footer}_`);

    return this.sendViaTwilio(to, lines.join('\n').trim());
  }

  /**
   * Handle incoming WhatsApp webhook
   */
  async handleIncomingMessage(rawMessage) {
    try {
      if (this.whatsappConfig.provider === 'twilio') {
        return this.handleTwilioWebhook(rawMessage);
      } else if (this.whatsappConfig.provider === 'meta') {
        return this.handleMetaWebhook(rawMessage);
      } else if (this.whatsappConfig.provider === '360dialog') {
        return this.handle360DialogWebhook(rawMessage);
      }
    } catch (error) {
      this.handleError(error, 'handleIncomingMessage');
    }
  }

  /**
   * Handle Twilio webhook format
   */
  handleTwilioWebhook(rawMessage) {
    this.log('Processing Twilio webhook', {
      from: rawMessage.From,
      messageId: rawMessage.MessageSid,
    });

    const normalized = this.normalizeMessage(rawMessage);
    return normalized;
  }

  /**
   * Handle Meta webhook format
   */
  handleMetaWebhook(rawMessage) {
    // Meta sends nested structure
    const entry = rawMessage.entry?.[0];
    const change = entry?.changes?.[0];
    const value = change?.value;
    const field = change?.field;

    if (field === 'smb_message_echoes') {
      return this.normalizeMetaEchoes(value);
    }
    // Other fields never run the agent. `history` in particular replays old media in
    // value.messages[], looking exactly like new inbound messages. Payloads without a field
    // fall through to the message handling below.
    if (field && field !== 'messages') {
      return null;
    }

    const message = value?.messages?.[0];

    if (!message) {
      // Status updates (sent, delivered, read, failed) of messages we sent, with Meta's
      // pricing info. Stored per message for delivery tracking and statistics
      // (deliveryStatusService). Failures are only reported here, after the send call
      // succeeded — e.g. when Meta can't fetch a media link.
      const status = value?.statuses?.[0];
      if (status) {
        this.log(`Message status update: ${status.status}`, { messageId: status.id, recipient: status.recipient_id });
        return this.normalizeMetaStatus(status);
      }
      throw new Error('Invalid Meta webhook format');
    }

    this.log('Processing Meta webhook', {
      from: message.from,
      messageId: message.id,
    });

    if (message.type === 'reaction') {
      return this.normalizeWhatsAppReaction(message);
    }

    const normalized = this.normalizeMessage(message);
    normalized.metaContact = change?.value?.contacts?.[0];
    return normalized;
  }

  /**
   * Normalize a Cloud API status: sent / delivered / read / failed, with pricing
   * (billable, category, pricing_model, type) and the conversation it was billed in.
   */
  normalizeMetaStatus(status) {
    return {
      type: 'status',
      status: status.status,
      user_identifier: status.recipient_id,
      message_id: status.id,
      timestamp: status.timestamp ? new Date(parseInt(status.timestamp, 10) * 1000) : new Date(),
      callback_data: status.biz_opaque_callback_data || null,
      pricing: status.pricing
        ? {
          billable: status.pricing.billable,
          category: status.pricing.category,
          pricing_model: status.pricing.pricing_model,
          type: status.pricing.type || null,
        }
        : null,
      conversation: status.conversation
        ? {
          id: status.conversation.id,
          origin_type: status.conversation.origin?.type || null,
          expiration_timestamp: status.conversation.expiration_timestamp
            ? new Date(parseInt(status.conversation.expiration_timestamp, 10) * 1000)
            : null,
        }
        : null,
      errors: (status.errors || []).map(error => ({
        code: error.code,
        title: error.title,
        message: error.message,
        details: error.error_data?.details,
      })),
    };
  }

  /**
   * Normalize smb_message_echoes: messages the business sent from the WhatsApp Business app
   * on a coexistence number. `from` is the business and `to` is the end user, whose number
   * identifies the conversation. One webhook can carry several.
   * @returns {Array<Object>|null} - Normalized echoes, or null if there are none
   */
  normalizeMetaEchoes(value) {
    const echoes = (value?.message_echoes || []).map(echo => ({
      ...this.normalizeMessage(echo),
      type: 'echo',
      user_identifier: echo.to,
      account_id: value.metadata?.phone_number_id || echo.from,
    }));
    return echoes.length > 0 ? echoes : null;
  }

  /**
   * Handle 360Dialog webhook format
   */
  handle360DialogWebhook(rawMessage) {
    this.log('Processing 360Dialog webhook', {
      from: rawMessage.from,
      messageId: rawMessage.id,
    });

    if (rawMessage.type === 'reaction') {
      return this.normalizeWhatsAppReaction(rawMessage);
    }

    const normalized = this.normalizeMessage(rawMessage);
    return normalized;
  }

  /**
   * Normalize a Cloud API reaction message (Meta/360Dialog).
   * An empty emoji means the user removed their reaction.
   */
  normalizeWhatsAppReaction(message) {
    return this.normalizeReaction(
      message,
      message.reaction?.message_id,
      message.reaction?.emoji
    );
  }

  /**
   * Extract user identifier from message
   */
  extractUserIdentifier(rawMessage) {
    // Twilio format
    if (rawMessage.From) {
      return rawMessage.From.replace('whatsapp:', '').replace('+', '');
    }
    // Meta/360Dialog format
    if (rawMessage.from) {
      return rawMessage.from;
    }
    throw new Error('Unable to extract user identifier from WhatsApp message');
  }

  /**
   * Extract message content
   */
  extractContent(rawMessage) {
    // Twilio format
    if (rawMessage.Body) {
      return rawMessage.Body;
    }
    // Meta/360Dialog format
    if (rawMessage.text?.body) {
      return rawMessage.text.body;
    }
    // Handle button replies, interactive messages, etc. The title is kept as the message
    // text (for the inbox and LLM agents); the stable ID is in channel_metadata.whatsapp.reply.
    if (rawMessage.button?.text || rawMessage.button?.payload) {
      return rawMessage.button.text || rawMessage.button.payload;
    }
    if (rawMessage.interactive?.button_reply?.title) {
      return rawMessage.interactive.button_reply.title;
    }
    if (rawMessage.interactive?.list_reply?.title) {
      return rawMessage.interactive.list_reply.title;
    }

    // Media captions (Meta sends caption inside the media object, not in text.body)
    if (rawMessage.image?.caption) return rawMessage.image.caption;
    if (rawMessage.video?.caption) return rawMessage.video.caption;
    if (rawMessage.document?.caption) return rawMessage.document.caption;

    return '';
  }

  /**
   * Interactive / button reply of an incoming message:
   *   interactive.button_reply → { type: 'button_reply', id, title }
   *   interactive.list_reply   → { type: 'list_reply', id, title, description }
   *   button (template quick reply) → { type: 'template_button', id: payload, title: text }
   * Twilio sends ButtonPayload / ButtonText.
   * @returns {Object|null}
   */
  extractReply(rawMessage) {
    const interactive = rawMessage.interactive;
    if (interactive?.button_reply) {
      return { type: 'button_reply', id: interactive.button_reply.id, title: interactive.button_reply.title };
    }
    if (interactive?.list_reply) {
      return {
        type: 'list_reply',
        id: interactive.list_reply.id,
        title: interactive.list_reply.title,
        description: interactive.list_reply.description || null,
      };
    }
    if (rawMessage.button) {
      return { type: 'template_button', id: rawMessage.button.payload || rawMessage.button.text, title: rawMessage.button.text };
    }
    if (rawMessage.ButtonPayload || rawMessage.ButtonText) {
      return { type: 'template_button', id: rawMessage.ButtonPayload || rawMessage.ButtonText, title: rawMessage.ButtonText || null };
    }
    return null;
  }

  /**
   * Extract channel metadata
   */
  extractChannelMetadata(rawMessage) {
    const metadata = {
      whatsapp: {
        phone_number: this.extractUserIdentifier(rawMessage),
      },
    };

    // Twilio format
    if (rawMessage.ProfileName) {
      metadata.whatsapp.profile_name = rawMessage.ProfileName;
    }
    if (rawMessage.WaId) {
      metadata.whatsapp.wa_id = rawMessage.WaId;
    }

    // Meta format
    if (rawMessage.from) {
      metadata.whatsapp.wa_id = rawMessage.from;
    }

    // Taps on reply buttons, list rows and template quick replies carry a stable ID —
    // flows and opt-out match on it, never on the (translatable, editable) title
    const reply = this.extractReply(rawMessage);
    if (reply) {
      metadata.whatsapp.reply = reply;
    }
    // The message this one replies to (e.g. the template whose button was tapped)
    if (rawMessage.context?.id) {
      metadata.whatsapp.context_message_id = rawMessage.context.id;
    }

    // If we have contact info from Meta webhook
    if (this.metaContact) {
      metadata.whatsapp.profile_name =
        this.metaContact.profile?.name || this.metaContact.wa_id;
    }

    return metadata;
  }

  /**
   * Extract timestamp
   */
  extractTimestamp(rawMessage) {
    // Meta format
    if (rawMessage.timestamp) {
      return new Date(parseInt(rawMessage.timestamp) * 1000);
    }
    return new Date();
  }

  /**
   * Extract message ID
   */
  extractMessageId(rawMessage) {
    // Twilio
    if (rawMessage.MessageSid) {
      return rawMessage.MessageSid;
    }
    // Meta/360Dialog
    if (rawMessage.id) {
      return rawMessage.id;
    }
    return null;
  }

  /**
   * Extract media attachments
   */
  extractMedia(rawMessage) {
    const media = [];

    // Twilio format
    const numMedia = parseInt(rawMessage.NumMedia || 0);
    for (let i = 0; i < numMedia; i++) {
      media.push({
        type: this.getMediaType(rawMessage[`MediaContentType${i}`]),
        url: rawMessage[`MediaUrl${i}`],
        mime_type: rawMessage[`MediaContentType${i}`],
        file_size: null,
      });
    }

    // Meta format
    if (rawMessage.image) {
      media.push({
        type: 'image',
        url: rawMessage.image.id, // Need to fetch URL separately
        mime_type: rawMessage.image.mime_type,
        file_size: null,
      });
    }
    if (rawMessage.video) {
      media.push({
        type: 'video',
        url: rawMessage.video.id,
        mime_type: rawMessage.video.mime_type,
        file_size: null,
      });
    }
    if (rawMessage.document) {
      media.push({
        type: 'document',
        url: rawMessage.document.id,
        mime_type: rawMessage.document.mime_type,
        file_size: null,
        filename: rawMessage.document.filename,
      });
    }
    if (rawMessage.audio) {
      media.push({
        type: 'audio',
        url: rawMessage.audio.id,
        mime_type: rawMessage.audio.mime_type,
        file_size: null,
      });
    }

    return media.length > 0 ? media : null;
  }

  /**
   * Get media type from MIME type
   */
  getMediaType(mimeType) {
    if (!mimeType) return 'document';
    if (mimeType.startsWith('image/')) return 'image';
    if (mimeType.startsWith('video/')) return 'video';
    if (mimeType.startsWith('audio/')) return 'audio';
    return 'document';
  }

  /**
   * Validate webhook signature
   */
  validateWebhook(req) {
    if (this.whatsappConfig.provider === 'twilio') {
      return this.validateTwilioSignature(req);
    } else if (this.whatsappConfig.provider === 'meta') {
      return this.validateMetaSignature(req);
    }
    return true; // 360Dialog uses API key auth
  }

  /**
   * Validate Twilio webhook signature
   */
  validateTwilioSignature(req) {
    const signature = req.headers['x-twilio-signature'];
    if (!signature) return false;

    const authToken = this.safeDecrypt(
      this.whatsappConfig.credentials.auth_token
    );

    const url = `${req.protocol}://${req.get('host')}${req.originalUrl}`;

    // Create expected signature
    const data = Object.keys(req.body)
      .sort()
      .reduce((acc, key) => acc + key + req.body[key], url);

    const expectedSignature = crypto
      .createHmac('sha1', authToken)
      .update(Buffer.from(data, 'utf-8'))
      .digest('base64');

    return signature === expectedSignature;
  }

  /**
   * Validate Meta webhook signature
   */
  validateMetaSignature(req) {
    const signature = req.headers['x-hub-signature-256'];
    if (!signature) return false;

    const appSecret = this.safeDecrypt(
      this.whatsappConfig.credentials.access_token
    );

    const expectedSignature =
      'sha256=' +
      crypto
        .createHmac('sha256', appSecret)
        .update(JSON.stringify(req.body))
        .digest('hex');

    return signature === expectedSignature;
  }

  /**
   * Format message with WhatsApp markdown
   */
  formatMessage(message, options = {}) {
    // WhatsApp supports basic markdown
    // *bold* _italic_ ~strikethrough~ ```code```
    return message;
  }
}

module.exports = WhatsAppService;
