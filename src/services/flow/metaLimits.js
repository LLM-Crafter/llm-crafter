'use strict';

/**
 * WhatsApp Cloud API limits Crafter enforces for flow messages.
 * The validator rejects flow definitions that break them; the sender checks
 * them again after variables are filled in.
 *
 * Source: Meta Cloud API reference (interactive and text messages).
 */
const LIMITS = Object.freeze({
  TEXT_BODY: 4096, // text message body
  INTERACTIVE_BODY: 1024, // body of button / list messages
  HEADER_TEXT: 60,
  FOOTER_TEXT: 60,
  MAX_BUTTONS: 3,
  BUTTON_TITLE: 20,
  BUTTON_ID: 256,
  LIST_BUTTON_LABEL: 20,
  MAX_LIST_ROWS: 10, // across all sections
  MAX_LIST_SECTIONS: 10,
  LIST_SECTION_TITLE: 24,
  LIST_ROW_TITLE: 24,
  LIST_ROW_DESCRIPTION: 72,
  LIST_ROW_ID: 200,
  MEDIA_CAPTION: 1024,
});

class MetaLimitError extends Error {
  constructor(problems) {
    super(`Message exceeds WhatsApp limits: ${problems.join('; ')}`);
    this.code = 'META_LIMIT_EXCEEDED';
    this.problems = problems;
    this.permanent = true;
  }
}

const len = s => (s ? Array.from(String(s)).length : 0);

/**
 * Problems with one outgoing (channel-neutral) flow message.
 * @param {Object} message - { type: 'text'|'media'|'buttons'|'list', ... }
 * @returns {string[]}
 */
function checkMessage(message) {
  const problems = [];
  const max = (value, limit, what) => {
    if (len(value) > limit) problems.push(`${what} is ${len(value)} characters (max ${limit})`);
  };

  switch (message.type) {
    case 'text':
      if (!message.text || !String(message.text).trim()) problems.push('text is empty');
      max(message.text, LIMITS.TEXT_BODY, 'text');
      break;
    case 'media':
      max(message.caption, LIMITS.MEDIA_CAPTION, 'caption');
      if (!message.url && !message.media_id) problems.push('media needs url or media_id');
      break;
    case 'buttons': {
      if (!message.body || !String(message.body).trim()) problems.push('body is empty');
      max(message.body, LIMITS.INTERACTIVE_BODY, 'body');
      max(message.header, LIMITS.HEADER_TEXT, 'header');
      max(message.footer, LIMITS.FOOTER_TEXT, 'footer');
      const buttons = message.buttons || [];
      if (buttons.length < 1 || buttons.length > LIMITS.MAX_BUTTONS) {
        problems.push(`${buttons.length} buttons (allowed 1–${LIMITS.MAX_BUTTONS})`);
      }
      const ids = new Set();
      buttons.forEach((b, i) => {
        max(b.title, LIMITS.BUTTON_TITLE, `button ${i + 1} title`);
        if (!b.title) problems.push(`button ${i + 1} has no title`);
        max(b.id, LIMITS.BUTTON_ID, `button ${i + 1} id`);
        if (ids.has(b.id)) problems.push(`duplicate button id "${b.id}"`);
        ids.add(b.id);
      });
      break;
    }
    case 'list': {
      if (!message.body || !String(message.body).trim()) problems.push('body is empty');
      max(message.body, LIMITS.INTERACTIVE_BODY, 'body');
      max(message.header, LIMITS.HEADER_TEXT, 'header');
      max(message.footer, LIMITS.FOOTER_TEXT, 'footer');
      if (!message.button_label) problems.push('list has no button label');
      max(message.button_label, LIMITS.LIST_BUTTON_LABEL, 'list button label');
      const sections = message.sections || [];
      if (sections.length < 1 || sections.length > LIMITS.MAX_LIST_SECTIONS) {
        problems.push(`${sections.length} sections (allowed 1–${LIMITS.MAX_LIST_SECTIONS})`);
      }
      const rows = sections.flatMap(s => s.rows || []);
      if (rows.length < 1 || rows.length > LIMITS.MAX_LIST_ROWS) {
        problems.push(`${rows.length} rows (allowed 1–${LIMITS.MAX_LIST_ROWS})`);
      }
      if (sections.length > 1 && sections.some(s => !s.title)) problems.push('every section needs a title when there are several');
      sections.forEach((s, i) => max(s.title, LIMITS.LIST_SECTION_TITLE, `section ${i + 1} title`));
      const ids = new Set();
      rows.forEach((r, i) => {
        if (!r.title) problems.push(`row ${i + 1} has no title`);
        max(r.title, LIMITS.LIST_ROW_TITLE, `row ${i + 1} title`);
        max(r.description, LIMITS.LIST_ROW_DESCRIPTION, `row ${i + 1} description`);
        max(r.id, LIMITS.LIST_ROW_ID, `row ${i + 1} id`);
        if (ids.has(r.id)) problems.push(`duplicate row id "${r.id}"`);
        ids.add(r.id);
      });
      break;
    }
    default:
      problems.push(`unknown message type "${message.type}"`);
  }
  return problems;
}

function assertMessage(message) {
  const problems = checkMessage(message);
  if (problems.length > 0) throw new MetaLimitError(problems);
}

module.exports = { LIMITS, MetaLimitError, checkMessage, assertMessage, len };
