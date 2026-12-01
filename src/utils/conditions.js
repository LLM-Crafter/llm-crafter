'use strict';

/**
 * JSON condition language (no eval). Used by flow `condition` nodes, trigger
 * notification rules and outbound audiences.
 *
 *   { "var": "points", "op": "gte", "value": 10 }
 *   { "all": [ cond, cond ] }   { "any": [ cond, cond ] }   { "not": cond }
 *   true | false
 *
 * Operators: eq, ne, gt, gte, lt, lte, in, nin, exists, empty, contains,
 *            starts_with, matches (regex string, case-insensitive).
 * `var` is a dot path into the evaluation context; `value` may instead be
 * `{ "var": "other.path" }` to compare two variables.
 */

const { lookup } = require('./valueTemplate');

const OPS = ['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'in', 'nin', 'exists', 'empty', 'contains', 'starts_with', 'matches'];

const num = v => (typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' && !isNaN(Number(v)) ? Number(v) : NaN);

function looseEqual(a, b) {
  if (a === b) return true;
  if (a === null || a === undefined || b === null || b === undefined) return false;
  const na = num(a);
  const nb = num(b);
  if (!isNaN(na) && !isNaN(nb)) return na === nb;
  return String(a).toLowerCase() === String(b).toLowerCase();
}

function compare(op, left, right) {
  switch (op) {
    case 'eq':
      return looseEqual(left, right);
    case 'ne':
      return !looseEqual(left, right);
    case 'gt':
      return num(left) > num(right);
    case 'gte':
      return num(left) >= num(right);
    case 'lt':
      return num(left) < num(right);
    case 'lte':
      return num(left) <= num(right);
    case 'in':
      return Array.isArray(right) && right.some(r => looseEqual(left, r));
    case 'nin':
      return Array.isArray(right) && !right.some(r => looseEqual(left, r));
    case 'exists':
      return (left !== undefined && left !== null) === (right === undefined ? true : Boolean(right));
    case 'empty': {
      const isEmpty =
        left === undefined || left === null || left === '' || (Array.isArray(left) && left.length === 0) ||
        (typeof left === 'object' && !Array.isArray(left) && Object.keys(left).length === 0);
      return isEmpty === (right === undefined ? true : Boolean(right));
    }
    case 'contains':
      if (Array.isArray(left)) return left.some(l => looseEqual(l, right));
      return typeof left === 'string' && String(left).toLowerCase().includes(String(right).toLowerCase());
    case 'starts_with':
      return typeof left === 'string' && left.toLowerCase().startsWith(String(right).toLowerCase());
    case 'matches':
      try {
        return typeof left === 'string' && new RegExp(String(right), 'i').test(left);
      } catch {
        return false;
      }
    default:
      throw new Error(`Unknown operator "${op}"`);
  }
}

function evaluate(condition, context) {
  if (condition === true || condition === false) return condition;
  if (!condition || typeof condition !== 'object') return false;
  if (Array.isArray(condition.all)) return condition.all.every(c => evaluate(c, context));
  if (Array.isArray(condition.any)) return condition.any.some(c => evaluate(c, context));
  if (condition.not !== undefined) return !evaluate(condition.not, context);
  if (condition.var !== undefined) {
    const left = lookup(context, condition.var);
    const right =
      condition.value && typeof condition.value === 'object' && !Array.isArray(condition.value) && condition.value.var
        ? lookup(context, condition.value.var)
        : condition.value;
    return compare(condition.op || 'eq', left, right);
  }
  return false;
}

/** Returns a list of problems (empty if the condition is well-formed). */
function validate(condition, path = 'condition') {
  if (condition === true || condition === false) return [];
  if (!condition || typeof condition !== 'object') return [`${path} must be an object or boolean`];
  if (Array.isArray(condition.all)) return condition.all.flatMap((c, i) => validate(c, `${path}.all[${i}]`));
  if (Array.isArray(condition.any)) return condition.any.flatMap((c, i) => validate(c, `${path}.any[${i}]`));
  if (condition.not !== undefined) return validate(condition.not, `${path}.not`);
  if (typeof condition.var !== 'string') return [`${path} needs "var" (or all/any/not)`];
  if (condition.op && !OPS.includes(condition.op)) return [`${path}.op "${condition.op}" is not one of ${OPS.join(', ')}`];
  if (condition.op === 'matches') {
    try {
      new RegExp(String(condition.value));
    } catch {
      return [`${path}.value is not a valid regular expression`];
    }
  }
  return [];
}

module.exports = { evaluate, validate, OPS };
