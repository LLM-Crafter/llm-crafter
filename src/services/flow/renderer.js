'use strict';

/**
 * Text rendering for flow messages (Mustache, no HTML escaping).
 *
 * The view has the conversation variables at the top level, plus:
 *   participant  { phone, profile_name, locale, variables, consent, document_counts }
 *   campaign     definition.campaign (name, dates, contacts…)
 *   locale, now
 *
 * Lists and progress, e.g. a "my entries" screen:
 *
 *   {{#entries}}• {{reference}} — {{status_label}}{{#reason}} ({{reason}}){{/reason}}
 *   {{/entries}}{{^entries}}You have not sent any entries yet.{{/entries}}
 *
 *   {{#regions}}{{name}}: {{done}}/{{goal}}
 *   {{/regions}}
 */

const Mustache = require('mustache');
const { resolveText } = require('./locale');

const noEscape = { escape: value => (value === null || value === undefined ? '' : String(value)) };

function render(template, view) {
  if (!template) return '';
  try {
    return Mustache.render(String(template), view, {}, noEscape).replace(/\n{3,}/g, '\n\n').trim();
  } catch (error) {
    // A malformed template must not break the conversation; the validator catches these first
    console.error('[FlowRenderer] Template error:', error.message);
    return String(template);
  }
}

/** Locale map (or string) → rendered text. */
function renderText(value, view, locale, defaultLocale) {
  return render(resolveText(value, locale, defaultLocale), view);
}

/** Throws if a template can't be parsed (for the validator). */
function assertTemplate(template) {
  Mustache.parse(String(template));
}

module.exports = { render, renderText, assertTemplate };
