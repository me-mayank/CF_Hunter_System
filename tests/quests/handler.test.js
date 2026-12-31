import { jest } from '@jest/globals';
import { createDailyQuestHandler } from '../../src/quests/handler.js';
import { getDailyQuestState } from '../../src/db/repositories/hunter.repository.js';
import { Hunter } from '../../src/db/models/Hunter.model.js';

const NOW = Date.UTC(2027, 0, 1, 12);
const date = '2027-01-01';
const snapshot = { version: 2, updatedAt: NOW, buckets: { 1000: { acd: [[123, 'A', 'One', 1]], cf: [] }, 1100: { acd: [[124, 'A1', 'Two', 2]], cf: [] }, 1300: { acd: [], cf: [[125, 'B', 'Three', 4]] } } };
const profile = { currentRating: 1100, progression: { version: 1, solvedMasks: {}, otherProblems: [] } };
function setup(overrides = {}) {
  const catalog = { get: jest.fn(async () => snapshot) };
  const getState = jest.fn(async () => profile);
  const handler = createDailyQuestHandler({ catalog, getState, now: () => NOW, ...overrides });
  // Exercise the actual Express handler without opening a network socket.
  async function call(handle = 'hunter', day = date) {
    const res = {
      statusCode: 200, body: null, headers: {},
      set(key, value) { this.headers[key] = value; return this; },
      status(code) { this.statusCode = code; return this; },
      json(body) { this.body = body; return this; }
    };
    await handler({ params: { handle }, query: { date: day } }, res, error => { throw error; });
    return res;
  }
  return { call, catalog, getState };
}

test('valid request performs a single read and returns only quest data without checkpoint/reward fields', async () => {
  const { call, getState } = setup();
  const result = await call();
  expect(result.statusCode).toBe(200);
  expect(result.headers['Cache-Control']).toBe('no-store');
  expect(result.body.problems.map(p => p.contestId)).toEqual([123, 124, 125]);
  expect(result.body.progression).toBeUndefined();
  expect(result.body.xp).toBeUndefined();
  expect(getState).toHaveBeenCalledTimes(1);
});

test('invalid input does no DB or catalog work; absent or incomplete checkpoint never registers', async () => {
  const { call, catalog, getState } = setup();
  expect((await call('hunter', 'bad')).statusCode).toBe(400);
  expect(getState).not.toHaveBeenCalled();
  expect(catalog.get).not.toHaveBeenCalled();
  getState.mockResolvedValueOnce(null).mockResolvedValueOnce({ currentRating: 1100 });
  expect((await call()).statusCode).toBe(404);
  expect((await call()).statusCode).toBe(409);
  expect(getState).toHaveBeenCalledTimes(2);
});

test('catalog failure does not query hunter state; overload immediately rejects optional requests and releases slots', async () => {
  let entered, release;
  const started = new Promise(resolve => { entered = resolve; });
  const catalog = { get: jest.fn(() => { entered(); return new Promise(resolve => { release = resolve; }); }) };
  const { call, getState } = setup({ catalog, maxConcurrent: 1 });
  const first = call();
  await started;
  const busy = await call();
  expect(busy.statusCode).toBe(503);
  expect(busy.body.error.code).toBe('QUEST_BUSY');
  expect(busy.headers['Retry-After']).toBe('60');
  release(null);
  const response = await first;
  expect(response.statusCode).toBe(503);
  expect(response.body.error.code).toBe('CATALOG_UNAVAILABLE');
  expect(getState).not.toHaveBeenCalled();
  catalog.get.mockResolvedValueOnce(snapshot);
  expect((await call()).statusCode).toBe(200);
});

test('repository uses a single normalized id lookup with a minimal projection', async () => {
  const lean = jest.fn(async () => profile);
  const select = jest.fn(() => ({ lean }));
  const find = jest.spyOn(Hunter, 'findById').mockReturnValue({ select });
  try {
    expect(await getDailyQuestState('Hunter')).toBe(profile);
    expect(find).toHaveBeenCalledTimes(1);
    expect(find).toHaveBeenCalledWith('hunter');
    expect(select).toHaveBeenCalledWith('currentRating progression.version progression.solvedMasks progression.otherProblems');
    expect(lean).toHaveBeenCalledTimes(1);
  } finally { find.mockRestore(); }
});
