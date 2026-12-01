'use strict';

/**
 * Minimal JSONPath for mapping connector replies to variables.
 *
 * Supported:
 *   $                 the whole document
 *   $.a.b  /  a.b     member access (leading "$." optional; plain dot paths as in
 *                     toolService.extractFromPath keep working)
 *   $['a b']          bracket member access
 *   $.items[0]        array index (negative counts from the end)
 *   $.items[*].id     wildcard → array of matches
 *   $..id             recursive descent → array of matches
 *   $.items.length    array length
 *
 * Paths without a wildcard or recursive descent return a single value (or
 * undefined); paths with one return an array.
 */

function tokenize(path) {
  let p = String(path || '').trim();
  if (p === '' || p === '$') return [];
  if (p.startsWith('$')) p = p.slice(1);
  else p = `.${p}`;

  const tokens = [];
  let i = 0;
  while (i < p.length) {
    if (p.startsWith('..', i)) {
      i += 2;
      const m = /^[A-Za-z0-9_$-]+|^\*/.exec(p.slice(i));
      if (!m) throw new Error(`Invalid JSONPath near "..": ${path}`);
      tokens.push({ type: 'descend', key: m[0] });
      i += m[0].length;
    } else if (p[i] === '.') {
      i += 1;
      const m = /^[A-Za-z0-9_$-]+|^\*/.exec(p.slice(i));
      if (!m) throw new Error(`Invalid JSONPath: ${path}`);
      tokens.push(m[0] === '*' ? { type: 'wildcard' } : { type: 'key', key: m[0] });
      i += m[0].length;
    } else if (p[i] === '[') {
      const end = p.indexOf(']', i);
      if (end === -1) throw new Error(`Unclosed "[" in JSONPath: ${path}`);
      const inner = p.slice(i + 1, end).trim();
      if (inner === '*') tokens.push({ type: 'wildcard' });
      else if (/^-?\d+$/.test(inner)) tokens.push({ type: 'index', index: Number(inner) });
      else if (/^(['"]).*\1$/.test(inner)) tokens.push({ type: 'key', key: inner.slice(1, -1) });
      else throw new Error(`Unsupported JSONPath selector [${inner}] in ${path}`);
      i = end + 1;
    } else {
      throw new Error(`Invalid JSONPath: ${path}`);
    }
  }
  return tokens;
}

function descend(node, key, out) {
  if (node === null || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    node.forEach(child => {
      if (key === '*') out.push(child);
      descend(child, key, out);
    });
    return;
  }
  for (const [k, v] of Object.entries(node)) {
    if (key === '*' || k === key) out.push(v);
    descend(v, key, out);
  }
}

/**
 * @param {*} doc
 * @param {string} path
 * @returns {*} value, or array of values for multi-match paths
 */
function query(doc, path) {
  const tokens = tokenize(path);
  let nodes = [doc];
  let multi = false;
  for (const token of tokens) {
    const next = [];
    for (const node of nodes) {
      if (node === undefined || node === null) continue;
      if (token.type === 'key') {
        if (token.key === 'length' && Array.isArray(node)) next.push(node.length);
        else if (typeof node === 'object' && token.key in node) next.push(node[token.key]);
      } else if (token.type === 'index') {
        if (Array.isArray(node)) {
          const idx = token.index < 0 ? node.length + token.index : token.index;
          if (idx >= 0 && idx < node.length) next.push(node[idx]);
        }
      } else if (token.type === 'wildcard') {
        multi = true;
        if (Array.isArray(node)) next.push(...node);
        else if (typeof node === 'object') next.push(...Object.values(node));
      } else if (token.type === 'descend') {
        multi = true;
        descend(node, token.key, next);
      }
    }
    nodes = next;
  }
  return multi ? nodes : nodes[0];
}

/** Throws if the path can't be parsed (for validators). */
function assertValid(path) {
  tokenize(path);
  return true;
}

/**
 * Apply a mapping { variable: path } to a document.
 * Values that are not strings starting with "$" are taken literally.
 */
function applyMapping(doc, mapping = {}) {
  const out = {};
  for (const [variable, path] of Object.entries(mapping || {})) {
    if (typeof path === 'string' && path.startsWith('$')) out[variable] = query(doc, path);
    else out[variable] = path;
  }
  return out;
}

module.exports = { query, applyMapping, assertValid, tokenize };
