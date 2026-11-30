'use strict';

/**
 * The campaign API scopes can be granted to user API keys: the route validators
 * and the controller use the same list as the UserApiKey model.
 */

jest.mock('../src/models/Organization', () => ({ findById: jest.fn() }));
jest.mock('../src/models/Project', () => ({ find: jest.fn() }));

const { validationResult } = require('express-validator');
const UserApiKey = require('../src/models/UserApiKey');
const Organization = require('../src/models/Organization');
const router = require('../src/routes/userApiKeys');
const controller = require('../src/controllers/userApiKeyController');

const CAMPAIGN_SCOPES = [
  'agents:write', 'flows:read', 'flows:write', 'connectors:read', 'connectors:write',
  'participants:read', 'participants:write', 'outbound:read', 'outbound:write',
  'templates:read', 'templates:write', 'events:read', 'events:write', 'stats:read', 'media:read',
];

/** Runs the express-validator chains of a route and returns the error messages. */
async function routeErrors(method, path, body) {
  const layer = router.stack.find(l => l.route?.path === path && l.route.methods[method]);
  const req = { body, params: {}, query: {}, headers: {} };
  for (const { handle } of layer.route.stack) {
    if (typeof handle.run === 'function') await handle.run(req);
  }
  return validationResult(req).array().map(e => e.msg);
}

const mockRes = () => {
  const res = {};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  return res;
};

test('the model, routes and controller accept every campaign scope', async () => {
  for (const scope of CAMPAIGN_SCOPES) expect(UserApiKey.API_KEY_SCOPES).toContain(scope);
  expect(await routeErrors('post', '/', { name: 'Campaign key', scopes: CAMPAIGN_SCOPES })).toEqual([]);
  expect(await routeErrors('put', '/:keyId', { scopes: ['flows:write', 'agents:read'] })).toEqual([]);
  expect((await routeErrors('post', '/', { name: 'Bad key', scopes: ['flows:delete'] })).join()).toContain('Invalid scopes: flows:delete');
});

test('createApiKey stores a key with campaign scopes', async () => {
  Organization.findById.mockResolvedValue({ members: [{ user: 'user-1', role: 'member' }] });
  jest.spyOn(UserApiKey, 'countDocuments').mockResolvedValue(0);
  const save = jest.spyOn(UserApiKey.prototype, 'save').mockResolvedValue();
  const res = mockRes();
  await controller.createApiKey({
    params: { orgId: 'org-1' },
    user: { _id: 'user-1' },
    body: { name: 'Campaign key', scopes: ['flows:write', 'participants:read', 'agents:read'] },
  }, res);
  expect(res.status).toHaveBeenCalledWith(201);
  expect(res.json.mock.calls[0][0].data.scopes).toEqual(['flows:write', 'participants:read', 'agents:read']);
  expect(save).toHaveBeenCalled();
});
