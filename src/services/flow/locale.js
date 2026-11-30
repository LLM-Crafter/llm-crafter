'use strict';

/**
 * Locale handling for flows. Every text in a flow is a per-locale map
 * ({ "en-GB": "Hello", "fr-FR": "Bonjour" }); a plain string is used for every locale.
 *
 * Locale selection (definition.locale_selection.strategy):
 *   fixed         always default_locale
 *   phone_prefix  longest matching prefix of the participant's E.164 phone in prefix_map
 *   participant   the participant's stored locale, else phone_prefix, else default
 *   ask           default_locale until a button/list option with `set_locale` is chosen
 */

/** Pick the text for a locale: exact → same language → default → first. */
function resolveText(value, locale, defaultLocale) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string' || typeof value === 'number') return String(value);
  if (typeof value !== 'object' || Array.isArray(value)) return '';
  if (locale && value[locale] !== undefined) return String(value[locale]);
  const lang = locale ? locale.split('-')[0] : null;
  if (lang) {
    const sameLang = Object.keys(value).find(k => k.split('-')[0] === lang);
    if (sameLang) return String(value[sameLang]);
  }
  if (defaultLocale && value[defaultLocale] !== undefined) return String(value[defaultLocale]);
  const first = Object.values(value)[0];
  return first === undefined ? '' : String(first);
}

/** Same, for maps of arrays (keyword lists). */
function resolveList(value, locale, defaultLocale) {
  if (!value) return [];
  if (Array.isArray(value)) return value.map(String);
  if (typeof value === 'string') return [value];
  const all = new Set();
  // Keywords are matched in the active locale and the default one
  for (const key of [locale, defaultLocale]) {
    if (key && Array.isArray(value[key])) value[key].forEach(v => all.add(String(v)));
  }
  if (all.size === 0) Object.values(value).flat().forEach(v => all.add(String(v)));
  return [...all];
}

function chooseLocale(definition, { participant = null, phone = null } = {}) {
  const sel = definition.locale_selection || {};
  const def = definition.default_locale || (definition.locales || [])[0] || 'en';
  const supported = definition.locales?.length ? definition.locales : [def];
  const fromPrefix = () => {
    const p = phone || participant?.phone;
    if (!p || !sel.prefix_map) return null;
    const match = Object.keys(sel.prefix_map)
      .filter(prefix => p.startsWith(prefix))
      .sort((a, b) => b.length - a.length)[0];
    return match ? sel.prefix_map[match] : null;
  };
  let chosen = null;
  switch (sel.strategy) {
    case 'phone_prefix':
      chosen = fromPrefix();
      break;
    case 'participant':
      chosen = participant?.locale || fromPrefix();
      break;
    default:
      chosen = null;
  }
  return chosen && supported.includes(chosen) ? chosen : def;
}

/** Normalised form for keyword matching: lowercase, no accents, trimmed, no end punctuation. */
function normalizeKeyword(text) {
  return String(text || '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[\s!¡?¿.,;:"'()*_~-]+|[\s!¡?¿.,;:"'()*_~-]+$/g, '');
}

module.exports = { resolveText, resolveList, chooseLocale, normalizeKeyword };
