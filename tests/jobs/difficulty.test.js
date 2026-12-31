import { jest } from '@jest/globals';
import { computeHunterProfile } from '../../src/engine/index.js';
const now = Math.floor(Date.now() / 1000);
const problem = { contestId: 456, index: 'B', tags: [] };
const profiles = new Map();
const catalogRows = new Map();
const keysOf = profile => (profile.progression.pendingDifficulties || []).map(p => p.key);
const allKeys = () => [...new Set([...profiles.values()].flatMap(keysOf))];
const distinct = jest.fn(async (_field, query) => {
  const wanted = query['progression.pendingDifficulties.key'].$in;
  return wanted ? allKeys().filter(key => wanted.includes(key)) : allKeys();
});
const find = jest.fn(query => {
  const matching = [...profiles.values()].filter(p => p.progression.pendingDifficulties?.some(entry =>
    query.$or.some(q => q['progression.pendingDifficulties.key']?.$in?.includes(entry.key) ||
      q['progression.pendingDifficulties.expiresAt']?.$lte >= entry.expiresAt)));
  const cursor = {
    sort: () => cursor, limit: n => { matching.splice(n); return cursor; },
    select: () => cursor, lean: async () => structuredClone(matching)
  };
  return cursor;
});
jest.unstable_mockModule('../../src/db/models/Hunter.model.js', () => ({ Hunter: { distinct, find } }));
const bulkWrite = jest.fn(async writes => {
  for (const row of writes) catalogRows.set(row.updateOne.filter._id, { _id: row.updateOne.filter._id, ...row.updateOne.update.$set });
});
jest.unstable_mockModule('../../src/db/models/PendingProblem.model.js', () => ({ PendingProblem: {
  find: ({ _id }) => ({ lean: async () => _id.$in.flatMap(key => catalogRows.has(key) ? [catalogRows.get(key)] : []) }),
  bulkWrite,
  deleteMany: async ({ _id }) => { for (const key of _id.$in) catalogRows.delete(key); }
} }));
const saveCheckpoint = jest.fn(async profile => { profiles.set(profile.handle, profile); });
jest.unstable_mockModule('../../src/db/repositories/hunter.repository.js', () => ({ saveCheckpoint }));
jest.unstable_mockModule('../../src/db/repositories/systemConfig.repository.js', () => ({ getAllConfig: async () => ({}) }));
const emitEvent = jest.fn();
jest.unstable_mockModule('../../src/realtime/sseHub.js', () => ({ emitEvent }));
const { processDifficultyJob } = await import('../../src/jobs/reconcileDifficulty.job.js');

function add(handle, rating = 1200, time = now - 10) {
  profiles.set(handle, computeHunterProfile({
    userInfo: { handle, rating },
    userStatus: [{ id: 1, verdict: 'OK', problem, creationTimeSeconds: time }],
    userRating: [{ ratingUpdateTimeSeconds: time - 1, newRating: rating }]
  }));
}
beforeEach(() => { profiles.clear(); catalogRows.clear(); jest.clearAllMocks(); });

test('one catalog request fans out different XP; replay and cleanup are safe', async () => {
  add('a', 1200); add('b', 1600);
  const fetchCatalog = jest.fn(async () => ({ problems: [{ ...problem, rating: 1600 }] }));
  expect(await processDifficultyJob({ now, fetchCatalog })).toEqual({ checked: 1, reconciled: 2 });
  expect(fetchCatalog).toHaveBeenCalledTimes(1);
  expect(profiles.get('a').progression.totalXP).toBe(200);
  expect(profiles.get('b').progression.totalXP).toBe(100);
  expect(profiles.get('a').progression.pendingDifficulties).toBeUndefined();
  expect(catalogRows.size).toBe(0);
  expect(await processDifficultyJob({ now, fetchCatalog })).toEqual({ checked: 0, reconciled: 0 });
  expect(saveCheckpoint).toHaveBeenCalledTimes(2);
});

test('unrated lookup cache prevents repeated CF requests; expired reward cleans up', async () => {
  add('a');
  const fetchCatalog = jest.fn(async () => ({ problems: [] }));
  expect(await processDifficultyJob({ now, fetchCatalog })).toEqual({ checked: 1, reconciled: 0 });
  expect(await processDifficultyJob({ now: now + 60, fetchCatalog })).toEqual({ checked: 0, reconciled: 0 });
  expect(fetchCatalog).toHaveBeenCalledTimes(1);
  expect(await processDifficultyJob({ now: now + 30 * 86400, fetchCatalog })).toEqual({ checked: 1, reconciled: 1 });
  expect(profiles.get('a').progression.totalXP).toBe(25);
  expect(catalogRows.size).toBe(0);
});

test('batch cap protects live work; cached rating allows subsequent fan-out without another catalog fetch', async () => {
  for (let i = 0; i < 55; i++) add('hunter' + i);
  const fetchCatalog = jest.fn(async () => ({ problems: [{ ...problem, rating: 1600 }] }));
  expect(await processDifficultyJob({ now, fetchCatalog })).toEqual({ checked: 1, reconciled: 50 });
  expect(await processDifficultyJob({ now: now + 60, fetchCatalog })).toEqual({ checked: 0, reconciled: 5 });
  expect(fetchCatalog).toHaveBeenCalledTimes(1);
});
