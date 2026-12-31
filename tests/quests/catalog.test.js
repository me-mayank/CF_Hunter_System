import { jest } from '@jest/globals';
import { buildCatalog, createCatalogCache, CATALOG_TTL, REFRESH_BACKOFF } from '../../src/quests/catalog.js';
import { generateDailyQuest, validQuestDate } from '../../src/quests/generate.js';

const NOW = Date.UTC(2027, 0, 1, 12);
export const fixture = {
  problems: [800, 900, 1000, 1100, 1200, 1300, 1400, 1500, 1600, 3500].flatMap(rating =>
    Array.from({ length: 200 }, (_, i) => ({ contestId: rating * 100 + i, index: i % 2 ? 'A1' : 'A',
      rating, name: 'Problem ' + rating + ' ' + i }))),
  problemStatistics: []
};

test('catalog is bounded, deduplicated, rated, practice-only and rotation preserves popular entries', () => {
  const data = { ...fixture, problems: [...fixture.problems, fixture.problems[0],
    { contestId: 1, index: 'A', name: 'Unrated' },
    { contestId: 2, index: 'A', rating: 800, name: 'Custom', problemsetName: 'Special' },
    { contestId: 3, index: 'B', rating: 3600, name: 'Outside range' },
    { contestId: 4, index: 'bad', rating: 800, name: 'Invalid' }],
    problemStatistics: [{ contestId: 80000, index: 'A', solvedCount: 99999 }] };
  const a = buildCatalog(data, NOW);
  const b = buildCatalog(data, NOW + CATALOG_TTL);
  expect(Object.keys(a.buckets)).toHaveLength(10);
  for (const rows of Object.values(a.buckets)) {
    expect(rows).toHaveLength(100);
    expect(new Set(rows.map(([id, index]) => id + ':' + index)).size).toBe(100);
    expect(rows.every(row => row.length === 3)).toBe(true);
  }
  expect(a.buckets[800][0]).toEqual([80000, 'A', 'Problem 800 0']);
  expect(b.buckets[800][0]).toEqual(a.buckets[800][0]);
  expect(b.buckets[800]).not.toEqual(a.buckets[800]);
  expect(JSON.stringify(a).length).toBeLessThan(250_000);
  expect(() => buildCatalog({ problems: [] }, NOW)).toThrow();
});

test('cold fan-in makes one catalog read/fetch/write; warm quests never touch persistent catalogue', async () => {
  const load = jest.fn(async () => null);
  const fetchCatalog = jest.fn(async () => fixture);
  const save = jest.fn(async () => {});
  const cache = createCatalogCache({ load, save, fetchCatalog, now: () => NOW });
  const values = await Promise.all(Array.from({ length: 100 }, () => cache.get()));
  expect(values.every(value => value === values[0])).toBe(true);
  for (let i = 0; i < 100; i++) expect(await cache.get()).toBe(values[0]);
  expect(load).toHaveBeenCalledTimes(1);
  expect(fetchCatalog).toHaveBeenCalledTimes(1);
  expect(save).toHaveBeenCalledTimes(1);
});

test('restart restores snapshot; stale reads remain available during refresh and errors back off', async () => {
  let clock = NOW;
  const old = buildCatalog(fixture, NOW);
  const load = jest.fn(async () => old);
  const fetchCatalog = jest.fn(async () => { throw new Error('CF offline'); });
  const save = jest.fn();
  const warn = jest.fn();
  const cache = createCatalogCache({ load, fetchCatalog, save, now: () => clock, warn });
  expect(await cache.get()).toBe(old);
  expect(fetchCatalog).not.toHaveBeenCalled();
  clock += CATALOG_TTL;
  expect((await Promise.all(Array.from({ length: 100 }, () => cache.get()))).every(value => value === old)).toBe(true);
  await new Promise(resolve => setImmediate(resolve));
  expect(fetchCatalog).toHaveBeenCalledTimes(1);
  expect(save).not.toHaveBeenCalled();
  expect(await cache.get()).toBe(old);
  expect(fetchCatalog).toHaveBeenCalledTimes(1);
  clock += REFRESH_BACKOFF;
  fetchCatalog.mockResolvedValueOnce(fixture);
  expect(await cache.get()).toBe(old);
  await new Promise(resolve => setImmediate(resolve));
  expect((await cache.get()).updatedAt).toBe(clock);
  expect(save).toHaveBeenCalledTimes(1);
});

test('cold failure suppresses repeated external fetches and recovers on the next eligible request', async () => {
  let clock = NOW;
  const fetchCatalog = jest.fn(async () => { throw new Error('offline'); });
  const cache = createCatalogCache({ load: async () => null, save: async () => {}, fetchCatalog, now: () => clock, warn: () => {} });
  expect(await cache.get()).toBeNull();
  expect(await cache.get()).toBeNull();
  expect(fetchCatalog).toHaveBeenCalledTimes(1);
  clock += REFRESH_BACKOFF;
  fetchCatalog.mockResolvedValueOnce(fixture);
  expect((await cache.get()).version).toBe(1);
  expect(fetchCatalog).toHaveBeenCalledTimes(2);
});

const profile = { currentRating: 1110, progression: { version: 1, solvedMasks: {}, otherProblems: [] } };
const base = { handle: 'Hunter', date: '2027-01-01', profile, snapshot: buildCatalog(fixture, NOW) };

test('quest is deterministic per handle/date and offers three near-rating distinct problems', () => {
  const a = generateDailyQuest(base);
  expect(a).toEqual(generateDailyQuest({ ...base, handle: 'hunter' }));
  expect(a.problems.map(p => p.rating)).toEqual([1000, 1100, 1300]);
  expect(new Set(a.problems.map(p => p.contestId + p.index)).size).toBe(3);
  expect(generateDailyQuest({ ...base, date: '2027-01-02' }).problems).not.toEqual(a.problems);
});

test('filters previously solved bitmasks and exceptional problem keys; stays close when buckets exhaust', () => {
  const snapshot = { version: 1, updatedAt: NOW, buckets: {
    800: [[1, 'A', 'Solved normal'], [2, 'A1', 'Solved exceptional']],
    900: [[3, 'B', 'Unsolved B']],
    1000: [[4, 'A2', 'Unsolved A2']],
    3500: [[5, 'A', 'Too hard']]
  } };
  const hunter = { currentRating: 800, progression: { version: 1, solvedMasks: { 1: 1 }, otherProblems: ['[2,null,"A1",null]'] } };
  const result = generateDailyQuest({ ...base, profile: hunter, snapshot });
  expect(result.problems.map(p => p.contestId)).toEqual([3, 4]);
  expect(generateDailyQuest({ ...base, profile: { currentRating: 0 }, snapshot })).toBeNull();
});

test('valid dates respect surrounding UTC day and reject invalid calendar days', () => {
  for (const date of ['2026-12-31', '2027-01-01', '2027-01-02']) expect(validQuestDate(date, NOW)).toBe(true);
  for (const date of ['2027-01-03', '2027-02-30', '2027-1-01', 'bad', ['2027-01-01']]) expect(validQuestDate(date, NOW)).toBe(false);
});
