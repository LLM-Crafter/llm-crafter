'use strict';

/**
 * Value templates used by connector actions, outbound variables and flow
 * input/output mappings:
 *
 *   "{{participant.phone}}"          → the raw value (type kept: number, object…)
 *   "Hi {{name}}, {{points}} pts"    → string interpolation (missing → "")
 *   { "a": "{{x}}", "b": ["{{y}}"] } → rendered recursively
 *
 * Paths use dots and [n] indices: "documents[0].status".
 */

const WHOLE = /^\{\{\s*([A-Za-z0-9_$.[\]-]+)\s*\}\}$/;
const PART = /\{\{\s*([A-Za-z0-9_$.[\]-]+)\s*\}\}/g;

function lookup(view, path) {
  const parts = String(path).replace(/\[(\d+)\]/g, '.$1').split('.').filter(Boolean);
  let node = view;
  for (const part of parts) {
    if (node === null || node === undefined) return undefined;
    node = node[part];
  }
  return node;
}

function stringify(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

function render(template, view) {
  if (typeof template === 'string') {
    const whole = template.match(WHOLE);
    if (whole) return lookup(view, whole[1]);
    return template.replace(PART, (_, path) => stringify(lookup(view, path)));
  }
  if (Array.isArray(template)) return template.map(item => render(item, view));
  if (template && typeof template === 'object') {
    return Object.fromEntries(Object.entries(template).map(([k, v]) => [k, render(v, view)]));
  }
  return template;
}

/** Variable names referenced by a template (for validators). */
function references(template, out = new Set()) {
  if (typeof template === 'string') {
    for (const m of template.matchAll(PART)) out.add(m[1]);
  } else if (Array.isArray(template)) {
    template.forEach(t => references(t, out));
  } else if (template && typeof template === 'object') {
    Object.values(template).forEach(t => references(t, out));
  }
  return out;
}

module.exports = { render, lookup, references };
