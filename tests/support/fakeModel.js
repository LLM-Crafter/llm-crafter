'use strict';

/**
 * Tiny in-memory stand-in for a Mongoose model, for tests that mock models
 * (no database). Supports the query shapes the campaign code uses:
 *   findOne / find / findById / exists / countDocuments (chainable: select, sort,
 *   skip, limit, lean, populate), create, updateOne, updateMany, deleteOne,
 *   deleteMany, findOneAndUpdate (upsert, $set/$setOnInsert/$inc/$push), distinct.
 * Filters: equality (dotted paths, array contains), $in, $nin, $ne, $exists,
 * $gt/$gte/$lt/$lte, $regex, $or, $and, $elemMatch.
 */

const { randomUUID } = require('crypto');

function get(obj, path) {
  return String(path).split('.').reduce((cur, key) => {
    if (cur === undefined || cur === null) return undefined;
    if (Array.isArray(cur) && !/^\d+$/.test(key)) return cur.map(c => (c ? c[key] : undefined));
    return cur[key];
  }, obj);
}

function set(obj, path, value) {
  const keys = String(path).split('.');
  let cur = obj;
  keys.slice(0, -1).forEach(k => {
    if (cur[k] === undefined || cur[k] === null || typeof cur[k] !== 'object') cur[k] = {};
    cur = cur[k];
  });
  cur[keys[keys.length - 1]] = value;
}

const eq = (a, b) => (a instanceof Date || b instanceof Date ? new Date(a).getTime() === new Date(b).getTime() : String(a) === String(b));

function matchValue(actual, cond) {
  const values = Array.isArray(actual) ? actual.flat() : [actual];
  if (cond && typeof cond === 'object' && !Array.isArray(cond) && !(cond instanceof Date) && !(cond instanceof RegExp)) {
    return Object.entries(cond).every(([op, v]) => {
      switch (op) {
        case '$in':
          return values.some(a => v.some(x => (x === null ? a === null || a === undefined : eq(a, x))));
        case '$nin':
          return !values.some(a => v.some(x => eq(a, x)));
        case '$ne':
          return v === null ? values.some(a => a !== null && a !== undefined) : !values.some(a => eq(a, v));
        case '$eq':
          return values.some(a => eq(a, v));
        case '$exists':
          return (actual !== undefined) === Boolean(v);
        case '$gt':
          return values.some(a => a !== undefined && a !== null && a > v);
        case '$gte':
          return values.some(a => a !== undefined && a !== null && a >= v);
        case '$lt':
          return values.some(a => a !== undefined && a !== null && a < v);
        case '$lte':
          return values.some(a => a !== undefined && a !== null && a <= v);
        case '$regex':
          return values.some(a => typeof a === 'string' && new RegExp(v).test(a));
        case '$elemMatch':
          return Array.isArray(actual) && actual.some(item => matches(item, v));
        default:
          return false;
      }
    });
  }
  if (cond === null) return actual === null || actual === undefined;
  if (cond instanceof RegExp) return values.some(a => cond.test(a));
  return values.some(a => eq(a, cond));
}

function matches(doc, filter = {}) {
  return Object.entries(filter || {}).every(([key, cond]) => {
    if (key === '$or') return cond.some(f => matches(doc, f));
    if (key === '$and') return cond.every(f => matches(doc, f));
    return matchValue(get(doc, key), cond);
  });
}

/**
 * Expands positional paths: "arr.$.x" (first element matched by the filter) and
 * "arr.$[id].x" (every element matched by arrayFilters) into concrete paths.
 */
function expandPath(doc, path, filter = {}, arrayFilters = []) {
  const pos = path.indexOf('.$.');
  if (pos !== -1 || path.endsWith('.$')) {
    const prefix = path.slice(0, pos !== -1 ? pos : path.length - 2);
    const rest = pos !== -1 ? path.slice(pos + 3) : '';
    const arr = get(doc, prefix) || [];
    const index = arr.findIndex(item =>
      Object.entries(filter).every(([k, cond]) => {
        if (k === prefix) return cond && cond.$elemMatch ? matches(item, cond.$elemMatch) : true;
        if (k.startsWith(`${prefix}.`)) return matchValue(get(item, k.slice(prefix.length + 1)), cond);
        return true;
      })
    );
    return index === -1 ? [] : [`${prefix}.${index}${rest ? `.${rest}` : ''}`];
  }
  const m = /^(.*?)\.\$\[(\w+)\](?:\.(.*))?$/.exec(path);
  if (m) {
    const [, prefix, name, rest] = m;
    const arr = get(doc, prefix) || [];
    const conds = Object.assign({}, ...arrayFilters.map(f => Object.fromEntries(Object.entries(f).filter(([k]) => k.startsWith(`${name}.`)).map(([k, v]) => [k.slice(name.length + 1), v]))));
    return arr.map((item, i) => (matches(item, conds) ? `${prefix}.${i}${rest ? `.${rest}` : ''}` : null)).filter(Boolean);
  }
  return [path];
}

function applyUpdate(doc, update, { inserting = false, filter = {}, arrayFilters = [] } = {}) {
  const hasOps = Object.keys(update).some(k => k.startsWith('$'));
  if (!hasOps) {
    Object.assign(doc, update);
    return;
  }
  // Positions are resolved against the document before the update, as MongoDB does
  const sets = Object.entries(update.$set || {}).map(([k, v]) => [expandPath(doc, k, filter, arrayFilters), v]);
  for (const [paths, v] of sets) for (const path of paths) set(doc, path, v);
  if (inserting) for (const [k, v] of Object.entries(update.$setOnInsert || {})) set(doc, k, v);
  for (const [k, v] of Object.entries(update.$inc || {})) for (const path of expandPath(doc, k, filter, arrayFilters)) set(doc, path, (get(doc, path) || 0) + v);
  for (const k of Object.keys(update.$unset || {})) set(doc, k, undefined);
  for (const [k, v] of Object.entries(update.$push || {})) {
    const arr = get(doc, k) || [];
    arr.push(...(v && v.$each ? v.$each : [v]));
    set(doc, k, arr);
  }
  for (const [k, v] of Object.entries(update.$pull || {})) {
    set(doc, k, (get(doc, k) || []).filter(item => !matches(item, v)));
  }
}

function fakeModel(name, { toJSON = null } = {}) {
  const docs = [];

  const wrap = raw => {
    if (!raw) return raw;
    const doc = raw;
    Object.defineProperty(doc, 'save', { value: async () => doc, enumerable: false, configurable: true, writable: true });
    // Spread first: the copy has no toJSON of its own, so stringify doesn't recurse
    const plainCopy = () => JSON.parse(JSON.stringify({ ...doc }));
    Object.defineProperty(doc, 'toObject', { value: plainCopy, enumerable: false, configurable: true, writable: true });
    Object.defineProperty(doc, 'toJSON', {
      value: () => (toJSON ? toJSON(plainCopy()) : plainCopy()),
      enumerable: false,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(doc, 'markModified', { value: () => {}, enumerable: false, configurable: true, writable: true });
    return doc;
  };

  const query = (resultFn) => {
    const state = { sort: null, skip: 0, limit: null };
    const q = {
      select: () => q,
      populate: () => q,
      lean: () => q,
      sort: s => {
        state.sort = s;
        return q;
      },
      skip: n => {
        state.skip = n;
        return q;
      },
      limit: n => {
        state.limit = n;
        return q;
      },
      exec: () => Promise.resolve(resultFn(state)),
      then: (resolve, reject) => Promise.resolve(resultFn(state)).then(resolve, reject),
      catch: reject => Promise.resolve(resultFn(state)).catch(reject),
      cursor: () => ({
        [Symbol.asyncIterator]: async function* () {
          for (const d of resultFn(state)) yield d;
        },
      }),
    };
    return q;
  };

  const sorted = (list, state) => {
    let out = [...list];
    if (state.sort) {
      const [[field, dir]] = Object.entries(state.sort);
      out.sort((a, b) => ((get(a, field) > get(b, field) ? 1 : get(a, field) < get(b, field) ? -1 : 0) * (dir < 0 ? -1 : 1)));
    }
    out = out.slice(state.skip || 0);
    if (state.limit) out = out.slice(0, state.limit);
    return out;
  };

  // Callable with `new`, like a Mongoose model: the document is stored on save()
  function Model(data = {}) {
    const doc = wrap({ _id: data._id || randomUUID(), created_at: new Date(), ...JSON.parse(JSON.stringify(data)) });
    Object.defineProperty(doc, 'save', {
      value: async () => {
        if (!docs.includes(doc)) docs.push(doc);
        return doc;
      },
      enumerable: false,
      configurable: true,
      writable: true,
    });
    return doc;
  }
  Object.assign(Model, {
    modelName: name,
    docs,
    reset() {
      docs.length = 0;
    },
    seed(...items) {
      for (const item of items) docs.push(wrap({ _id: item._id || randomUUID(), ...item }));
      return items;
    },
    findOne: jest.fn(filter => query(() => docs.find(d => matches(d, filter)) || null)),
    findById: jest.fn(id => query(() => docs.find(d => String(d._id) === String(id)) || null)),
    find: jest.fn(filter => query(state => sorted(docs.filter(d => matches(d, filter)), state))),
    exists: jest.fn(async filter => (docs.find(d => matches(d, filter)) ? { _id: docs.find(d => matches(d, filter))._id } : null)),
    countDocuments: jest.fn(async filter => docs.filter(d => matches(d, filter)).length),
    distinct: jest.fn(async (field, filter) => [...new Set(docs.filter(d => matches(d, filter)).map(d => get(d, field)))]),
    create: jest.fn(async data => {
      const items = Array.isArray(data) ? data : [data];
      const created = items.map(item => wrap({ _id: item._id || randomUUID(), created_at: new Date(), updated_at: new Date(), ...JSON.parse(JSON.stringify(item)) }));
      docs.push(...created);
      return Array.isArray(data) ? created : created[0];
    }),
    updateOne: jest.fn(async (filter, update, opts = {}) => {
      const doc = docs.find(d => matches(d, filter));
      if (!doc) {
        if (opts.upsert) {
          const fresh = wrap({ _id: filter._id || randomUUID() });
          applyUpdate(fresh, update, { inserting: true });
          docs.push(fresh);
          return { matchedCount: 0, modifiedCount: 0, upsertedCount: 1 };
        }
        return { matchedCount: 0, modifiedCount: 0 };
      }
      applyUpdate(doc, update, { filter, arrayFilters: opts.arrayFilters || [] });
      return { matchedCount: 1, modifiedCount: 1 };
    }),
    updateMany: jest.fn(async (filter, update, opts = {}) => {
      const hit = docs.filter(d => matches(d, filter));
      hit.forEach(d => applyUpdate(d, update, { filter, arrayFilters: opts.arrayFilters || [] }));
      return { matchedCount: hit.length, modifiedCount: hit.length };
    }),
    deleteOne: jest.fn(async filter => {
      const i = docs.findIndex(d => matches(d, filter));
      if (i >= 0) docs.splice(i, 1);
      return { deletedCount: i >= 0 ? 1 : 0 };
    }),
    deleteMany: jest.fn(async filter => {
      const before = docs.length;
      for (let i = docs.length - 1; i >= 0; i--) if (matches(docs[i], filter)) docs.splice(i, 1);
      return { deletedCount: before - docs.length };
    }),
    findOneAndUpdate: jest.fn((filter, update, opts = {}) =>
      query(() => {
        let doc = docs.find(d => matches(d, filter));
        let inserted = false;
        if (!doc && opts.upsert) {
          doc = wrap({ _id: filter._id || randomUUID(), created_at: new Date() });
          for (const [k, v] of Object.entries(filter)) if (!k.startsWith('$') && (typeof v !== 'object' || v === null)) set(doc, k, v);
          docs.push(doc);
          inserted = true;
        }
        if (!doc) return null;
        applyUpdate(doc, update, { inserting: inserted });
        if (opts.includeResultMetadata) return { value: doc, lastErrorObject: { updatedExisting: !inserted } };
        return doc;
      })
    ),
    aggregate: jest.fn(async () => []),
  });
  Model.findByIdAndUpdate = jest.fn((id, update, opts) => Model.findOneAndUpdate({ _id: id }, update, opts));
  return Model;
}

module.exports = { fakeModel, matches, get, set };
