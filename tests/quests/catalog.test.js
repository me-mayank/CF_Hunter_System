import { jest } from '@jest/globals';
import { buildCatalog, createCatalogCache, CATALOG_TTL, REFRESH_BACKOFF } from '../../src/quests/catalog.js';
import { generateDailyQuest, validQuestDate, questTargets } from '../../src/quests/generate.js';
import { focusMask } from '../../src/quests/policy.js';

const NOW = Date.UTC(2027, 0, 1, 12);
const fixture = {
  problems: [800, 900, 1000, 1100, 1200, 1300, 1400, 1500, 1600, 2500, 3500].flatMap(rating =>
    Array.from({ length: 200 }, (_, i) => ({ contestId: rating * 100 + i, index: i % 2 ? 'A1' : 'A',
      rating, name: 'Problem ' + rating + ' ' + i, tags: i % 5 ? ['math'] : ['implementation'] }))),
  problemStatistics: []
};
const ladder = (rating, id, tags = ['math'], index = 'A') => ({ contestId: String(id), index, rating, name: 'Ladder ' + id, tags, frequency: 50 });
const noLadders = async () => ({});

test('catalog is capped at 2500 and keeps prioritized ACD plus disjoint bounded fallback', () => {
  const data = { ...fixture, problems: [...fixture.problems, fixture.problems[0],
    { contestId: 1, index: 'A', name: 'Unrated' },
    { contestId: 2, index: 'A', rating: 800, name: 'Custom', problemsetName: 'Special' },
    { contestId: 3, index: 'B', rating: 2600, name: 'Outside range' },
    { contestId: 4, index: 'bad', rating: 800, name: 'Invalid' }],
    problemStatistics: [{ contestId: 80000, index: 'A', solvedCount: 99999 }] };
  const ladderBuckets = { 800: [ladder(800, 80000, ['constructive algorithms', 'math']),
    ...Array.from({ length: 130 }, (_, i) => ladder(800, 70000 + i)), ladder(800, 80000)],
    2500: [ladder(2500, 11, ['number theory']), ladder(2600, 12)],
    2600: [ladder(2600, 13)] };
  const a = buildCatalog(data, NOW, { ladderBuckets });
  expect(Object.keys(a.buckets)).toHaveLength(10);
  expect(a.buckets[2600]).toBeUndefined();
  expect(a.buckets[3500]).toBeUndefined();
  expect(a.buckets[800].acd).toHaveLength(100);
  expect(a.buckets[800].acd[0]).toEqual([80000, 'A', 'Ladder 80000', 3]);
  expect(a.buckets[800].cf).toHaveLength(50);
  expect(a.buckets[800].cf.some(row => row[0] === 80000)).toBe(false);
  expect(a.buckets[800].cf.filter(row => row[3] > 0).length).toBeGreaterThanOrEqual(40);
  expect(a.buckets[2500].acd).toEqual([[11, 'A', 'Ladder 11', 4]]);
  expect(a.buckets[900].cf).toHaveLength(100);
  for (const { acd, cf } of Object.values(a.buckets)) {
    const rows = [...acd, ...cf];
    expect(new Set(rows.map(([id, index]) => id + ':' + index)).size).toBe(rows.length);
    expect(rows.every(row => row.length === 4)).toBe(true);
  }
  const b = buildCatalog(data, NOW + CATALOG_TTL, { ladderBuckets });
  expect(b.buckets[900].cf).not.toEqual(a.buckets[900].cf);
  expect(JSON.stringify(a).length).toBeLessThan(250_000);
  expect(() => buildCatalog({ problems: [] }, NOW)).toThrow();
  expect(focusMask(['Constructive Algorithms', 'math', 'number theory', 'dp'])).toBe(7);
});

test('cold fan-in makes one read, one source sweep each, one write; warm quests never touch persistent catalogue', async () => {
  const load = jest.fn(async () => null);
  const fetchCatalog = jest.fn(async () => fixture);
  const fetchLadders = jest.fn(async () => ({ 1100: [ladder(1100, 12)] }));
  const save = jest.fn(async () => {});
  const cache = createCatalogCache({ load, save, fetchCatalog, fetchLadders, now: () => NOW });
  const values = await Promise.all(Array.from({ length: 100 }, () => cache.get()));
  expect(values.every(value => value === values[0])).toBe(true);
  for (let i = 0; i < 100; i++) expect(await cache.get()).toBe(values[0]);
  expect(load).toHaveBeenCalledTimes(1);
  expect(fetchCatalog).toHaveBeenCalledTimes(1);
  expect(fetchLadders).toHaveBeenCalledTimes(1);
  expect(save).toHaveBeenCalledTimes(1);
});

test('partial source outages preserve cached ladder buckets and fallback; missing ACD buckets use CF', () => {
  const old = buildCatalog(fixture, NOW, { ladderBuckets: { 800: [ladder(800, 11)], 900: [ladder(900, 12)] } });
  const next = buildCatalog(fixture, NOW + CATALOG_TTL, { ladderBuckets: { 900: [ladder(900, 13)] }, previous: old });
  expect(next.buckets[800].acd).toEqual(old.buckets[800].acd);
  expect(next.buckets[900].acd[0][0]).toBe(13);
  expect(next.buckets[1000].cf).toHaveLength(100);
  const noCF = buildCatalog(null, NOW + CATALOG_TTL, { ladderBuckets: { 800: [ladder(800, 15)] }, previous: old });
  expect(noCF.buckets[800].acd[0][0]).toBe(15);
  expect(noCF.buckets[900]).toEqual(old.buckets[900]);
  expect(noCF.buckets[1000].cf).toEqual(old.buckets[1000].cf);
});

test('restart restores snapshot; stale reads remain available during refresh and total errors back off', async () => {
  let clock = NOW;
  const old = buildCatalog(fixture, NOW);
  const load = jest.fn(async () => old);
  const fetchCatalog = jest.fn(async () => { throw new Error('CF offline'); });
  const fetchLadders = jest.fn(async () => { throw new Error('ACD offline'); });
  const save = jest.fn();
  const warn = jest.fn();
  const cache = createCatalogCache({ load, fetchCatalog, fetchLadders, save, now: () => clock, warn });
  expect(await cache.get()).toBe(old);
  expect(fetchCatalog).not.toHaveBeenCalled();
  expect(fetchLadders).not.toHaveBeenCalled();
  clock += CATALOG_TTL;
  expect((await Promise.all(Array.from({ length: 100 }, () => cache.get()))).every(value => value === old)).toBe(true);
  await new Promise(resolve => setImmediate(resolve));
  expect(fetchCatalog).toHaveBeenCalledTimes(1);
  expect(fetchLadders).toHaveBeenCalledTimes(1);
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

test('cold failure suppresses repeated external fetches and recovers from either source', async () => {
  let clock = NOW;
  const fetchCatalog = jest.fn(async () => { throw new Error('offline'); });
  const fetchLadders = jest.fn(noLadders);
  const cache = createCatalogCache({ load: async () => null, save: async () => {}, fetchCatalog, fetchLadders, now: () => clock, warn: () => {} });
  expect(await cache.get()).toBeNull();
  expect(await cache.get()).toBeNull();
  expect(fetchCatalog).toHaveBeenCalledTimes(1);
  expect(fetchLadders).toHaveBeenCalledTimes(1);
  clock += REFRESH_BACKOFF;
  fetchLadders.mockResolvedValueOnce({ 1000: [ladder(1000, 1)] });
  expect((await cache.get()).version).toBe(2);
  expect(fetchCatalog).toHaveBeenCalledTimes(2);
  expect(fetchLadders).toHaveBeenCalledTimes(2);
});

test('legacy snapshot remains an in-place fallback while refresh populates the primary pool', async () => {
  const old = { version: 1, updatedAt: NOW, buckets: { 1000: [[7, 'A', 'Old']], 3500: [[8, 'A', 'Too high']] } };
  const save = jest.fn(async () => {});
  const cache = createCatalogCache({ load: async () => old, save, fetchCatalog: async () => fixture,
    fetchLadders: async () => ({ 1000: [ladder(1000, 11)] }), now: () => NOW });
  const migrated = await cache.get();
  expect(migrated.buckets[3500]).toBeUndefined();
  expect(migrated.buckets[1000].acd[0][0]).toBe(11);
  expect(save).toHaveBeenCalledTimes(1);
  const unavailable = async () => { throw new Error('offline'); };
  const backups = createCatalogCache({ load: async () => old, save,
    fetchCatalog: unavailable, fetchLadders: unavailable, now: () => NOW, warn: () => {} });
  expect((await backups.get()).buckets[1000]).toEqual({ acd: [], cf: [[7, 'A', 'Old', 0]] });
  expect((await backups.get()).buckets[3500]).toBeUndefined();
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

test('strict priority: reasoning-tag ACD, other ACD, reasoning CF, ordinary CF at the requested rating', () => {
  const snapshot = { version: 2, updatedAt: NOW, buckets: {
    1000: { acd: [[1, 'A', 'Normal ladder', 0], [2, 'A', 'Preferred ladder', 1]], cf: [[3, 'A', 'Preferred CF', 7]] },
    1100: { acd: [[4, 'A', 'Normal ladder', 0]], cf: [[5, 'A', 'Preferred CF', 7]] },
    1300: { acd: [[6, 'A', 'Solved in ACD', 2]], cf: [[7, 'A', 'Normal CF', 0], [8, 'A', 'Preferred CF', 4]] }
  } };
  const result = generateDailyQuest({ ...base, snapshot, profile: { ...profile, progression: { version: 1, solvedMasks: { 6: 1 } } } });
  expect(result.problems.map(p => p.contestId)).toEqual([2, 4, 8]);
});

test('diversifies among reasoning tags when multiple focused ACD candidates are available', () => {
  const common = [[1, 'A', 'Constructive', 1], [2, 'A', 'Math', 2], [3, 'A', 'Number theory', 4]];
  const snapshot = { version: 2, updatedAt: NOW, buckets: { 2500: { acd: common, cf: [] } } };
  const result = generateDailyQuest({ ...base, snapshot, profile: { ...profile, currentRating: 2600 } });
  expect(result.problems.map(p => p.rating)).toEqual([2500, 2500, 2500]);
  expect(new Set(result.problems.map(p => p.contestId)).size).toBe(3);
});

test('selects a new reasoning tag instead of repeating one when equally rated ladder options exist', () => {
  const snapshot = { version: 2, updatedAt: NOW, buckets: {
    1000: { acd: [[21, 'A', 'Constructive', 1]], cf: [] },
    1100: { acd: [[22, 'A', 'Constructive again', 1], [23, 'A', 'Math', 2]], cf: [] },
    1300: { acd: [[24, 'A', 'Math again', 2], [25, 'A', 'Number theory', 4]], cf: [] }
  } };
  expect(generateDailyQuest({ ...base, snapshot }).problems.map(p => p.contestId)).toEqual([21, 23, 25]);
});

test('filters bitmasks and exceptional keys; never widens below clamped lower target or above 2500', () => {
  const pool = (acd = [], cf = []) => ({ acd, cf });
  const snapshot = { version: 2, updatedAt: NOW, buckets: {
    800: pool([[1, 'A', 'Solved normal', 1], [2, 'A1', 'Solved exceptional', 2]]),
    900: pool([[3, 'B', 'Unsolved B', 2]]),
    1000: pool([], [[4, 'A2', 'Unsolved A2', 4]]),
    2600: pool([[5, 'A', 'Too hard', 7]])
  } };
  const hunter = { currentRating: 800, progression: { version: 1, solvedMasks: { 1: 1 }, otherProblems: ['[2,null,"A1",null]'] } };
  expect(generateDailyQuest({ ...base, profile: hunter, snapshot }).problems.map(p => p.contestId)).toEqual([3, 4]);
  expect(generateDailyQuest({ ...base, profile: { ...hunter, currentRating: 1400 }, snapshot }).problems).toEqual([]);
  expect(generateDailyQuest({ ...base, profile: { ...hunter, currentRating: 2750 }, snapshot }).problems).toEqual([]);
  expect(generateDailyQuest({ ...base, profile: { currentRating: 0 }, snapshot })).toBeNull();
  expect(questTargets(0)).toEqual([800, 800, 1000]);
  expect(questTargets(800)).toEqual([800, 800, 1000]);
  expect(questTargets(1150)).toEqual([1100, 1200, 1400]);
  expect(questTargets(2400)).toEqual([2300, 2400, 2500]);
  expect(questTargets(2500)).toEqual([2400, 2500, 2500]);
  expect(questTargets(2600)).toEqual([2500, 2500, 2500]);
});

test('valid dates respect surrounding UTC day and reject invalid calendar days', () => {
  for (const date of ['2026-12-31', '2027-01-01', '2027-01-02']) expect(validQuestDate(date, NOW)).toBe(true);
  for (const date of ['2027-01-03', '2027-02-30', '2027-1-01', 'bad', ['2027-01-01']]) expect(validQuestDate(date, NOW)).toBe(false);
});
