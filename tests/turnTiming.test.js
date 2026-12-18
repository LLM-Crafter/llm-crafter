'use strict';

jest.mock('../src/utils/encryption', () => ({
  isEncrypted: () => false,
  decrypt: value => value,
}));
jest.mock('../src/services/toolService', () => ({ executeToolWithConfig: jest.fn() }));
jest.mock('../src/services/procedureService', () => ({
  processTurn: jest.fn(),
  checkToolAllowed: jest.fn(() => ({ allowed: true })),
  recordToolResult: jest.fn(),
  parseJsonResponse: () => null,
}));
jest.mock('../src/services/jevService', () => ({ isEnabled: () => false }));
jest.mock('../src/services/languageDetectionService', () => ({
  detectLanguage: jest.fn(),
  getModelForProvider: () => 'small-model',
}));
jest.mock('../src/services/openaiService');

const agentService = require('../src/services/agentService');
const Conversation = require('../src/models/Conversation');
const languageDetectionService = require('../src/services/languageDetectionService');
const procedureService = require('../src/services/procedureService');
const { createTurnClock, createStepLog } = require('../src/utils/turnClock');

const tick = (ms = 5) => new Promise(resolve => setTimeout(resolve, ms));

function makeAgent(config = {}, extra = {}) {
  return {
    config,
    api_key: { getDecryptedKey: () => 'key', provider: { name: 'openai' } },
    ...extra,
  };
}

function makeConversation() {
  return {
    _id: 'conv1',
    current_turn_language: 'en',
    metadata: { total_cost: 1, total_tokens_used: 10 },
    procedure_state: null,
    getDecryptedMessages: () => [{ role: 'user', content: 'Goedemiddag' }],
    save: jest.fn(),
  };
}

/** Detection that resolves after `ms`, so the test can see what ran meanwhile. */
function slowDetection(result, ms = 20) {
  languageDetectionService.detectLanguage.mockImplementation(
    () => new Promise(resolve => setTimeout(() => resolve(result), ms))
  );
}

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(Conversation, 'updateOne').mockResolvedValue({ acknowledged: true });
  procedureService.processTurn.mockResolvedValue(undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('turn clock', () => {
  test('stamps entries without timing as instant steps, in place', () => {
    const clock = createTurnClock();
    const log = createStepLog(clock);
    const entry = { step: 'a' };

    log.push(entry, { step: 'b', started_ms: 3, duration_ms: 7 });

    expect(log[0]).toBe(entry);
    expect(entry.started_ms).toEqual(expect.any(Number));
    expect(entry.duration_ms).toBe(0);
    expect(log[1]).toMatchObject({ started_ms: 3, duration_ms: 7 });
    expect(Object.keys(log)).toEqual(['0', '1']);
    expect(JSON.parse(JSON.stringify(log))).toHaveLength(2);
  });

  test('since() measures from a start offset', async () => {
    const clock = createTurnClock();
    const start = clock.elapsed();
    await tick(15);
    const timing = clock.since(start);
    expect(timing.started_ms).toBe(start);
    expect(timing.duration_ms).toBeGreaterThanOrEqual(10);
  });
});

describe('runChatbotTurn', () => {
  test('graph agents: detection runs alongside procedures and the graph, which waits for it only when asked', async () => {
    const order = [];
    slowDetection({ language: 'nl', confidence: 'high', usage: { cost: 0.5, total_tokens: 20 } });
    procedureService.processTurn.mockImplementation(async () => order.push('procedures done'));
    const conversation = makeConversation();
    const agent = makeAgent({ enable_small_agent_graph: true }, { procedures: [{ id: 'p1' }] });

    const result = await agentService.runChatbotTurn(agent, conversation, 'Goedemiddag', {}, {
      graph: async ({ clock, languageReady }) => {
        order.push(`graph started, language ${conversation.current_turn_language}`);
        await languageReady;
        order.push(`graph has language ${conversation.current_turn_language}`);
        const started = clock.elapsed();
        return { content: 'Hallo!', thinking_process: [{ step: 'responder', ...clock.since(started) }] };
      },
      react: () => {
        throw new Error('ReAct should not run');
      },
    });

    expect(order).toEqual(['procedures done', 'graph started, language en', 'graph has language nl']);
    expect(result.thinking_process.map(s => s.step)).toEqual(['language_detection', 'procedure_matching', 'responder']);
    const detection = result.thinking_process[0];
    expect(detection.reasoning).toContain('"nl"');
    expect(detection.started_ms).toBeLessThanOrEqual(result.thinking_process[1].started_ms + 1);
    expect(detection.duration_ms).toBeGreaterThanOrEqual(15);
    expect(result.thinking_process[1].reasoning).toBe('No procedure is active.');

    // Stored with updateOne (procedure matching may be saving the document) and mirrored in memory.
    expect(Conversation.updateOne).toHaveBeenCalledWith(
      { _id: 'conv1' },
      { $set: { current_turn_language: 'nl' }, $inc: { 'metadata.total_cost': 0.5, 'metadata.total_tokens_used': 20 } }
    );
    expect(conversation.save).not.toHaveBeenCalled();
    expect(conversation.metadata).toEqual({ total_cost: 1.5, total_tokens_used: 30 });
  });

  test('the turn waits for detection even when the graph never asks for the language', async () => {
    slowDetection({ language: 'nl', confidence: 'high', usage: null });
    const conversation = makeConversation();

    const result = await agentService.runChatbotTurn(makeAgent({ enable_small_agent_graph: true }), conversation, 'Hoi', {}, {
      graph: async () => ({ content: 'A colleague will take over.', thinking_process: [] }),
      react: () => null,
    });

    expect(conversation.current_turn_language).toBe('nl');
    expect(Conversation.updateOne).toHaveBeenCalledWith({ _id: 'conv1' }, { $set: { current_turn_language: 'nl' } });
    expect(result.thinking_process.map(s => s.step)).toEqual(['language_detection']);
  });

  test('ReAct agents start reasoning only once the language is known, but after procedures ran in parallel', async () => {
    const order = [];
    slowDetection({ language: 'fr', confidence: 'high', usage: null });
    procedureService.processTurn.mockImplementation(async () => order.push('procedures done'));
    const conversation = makeConversation();

    await agentService.runChatbotTurn(makeAgent({}), conversation, 'Bonjour à tous', {}, {
      graph: () => {
        throw new Error('graph should not run');
      },
      react: async () => {
        order.push(`react started, language ${conversation.current_turn_language}`);
        return { content: 'Bonjour !', thinking_process: [] };
      },
    });

    expect(order).toEqual(['procedures done', 'react started, language fr']);
  });

  test('no detection step when detection is disabled, and no procedure step without procedures', async () => {
    const result = await agentService.runChatbotTurn(
      makeAgent({ enable_small_agent_graph: true, enforce_language_detection: false }),
      makeConversation(),
      'Hi',
      {},
      { graph: async () => ({ content: 'Hi!', thinking_process: [{ step: 'responder' }] }), react: () => null }
    );

    expect(languageDetectionService.detectLanguage).not.toHaveBeenCalled();
    expect(result.thinking_process.map(s => s.step)).toEqual(['responder']);
  });

  test('a failed write does not fail the turn; the language is still set in memory', async () => {
    slowDetection({ language: 'de', confidence: 'high', usage: null }, 1);
    Conversation.updateOne.mockRejectedValue(new Error('db down'));
    const conversation = makeConversation();

    const result = await agentService.runChatbotTurn(makeAgent({ enable_small_agent_graph: true }), conversation, 'Guten Tag', {}, {
      graph: async ({ languageReady }) => {
        await languageReady;
        return { content: 'Hallo!', thinking_process: [] };
      },
      react: () => null,
    });

    expect(result.content).toBe('Hallo!');
    expect(conversation.current_turn_language).toBe('de');
  });
});
