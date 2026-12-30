import { jest } from '@jest/globals';
import { advanceProgression, fetchBoundary, submissionResult, rewardXP, streaksFromMasks, knownSolvedProblem } from '../../src/engine/progression.js';
import { computeHunterProfile } from '../../src/engine/index.js';
import { fetchUserStatus } from '../../src/collector/fetchUserStatus.js';

const accepted = (id, index, day = 30) => ({
  id, verdict: 'OK', creationTimeSeconds: day * 86400,
  problem: { contestId: 1, index, rating: 1600, tags: ['math'] }
});
const history = [{ ratingUpdateTimeSeconds: 86400, newRating: 1200 }];

test('pending verdicts hold only dependent solves and resume across a checkpoint', () => {
  const a = accepted(10, 'A', 29);
  const b = accepted(11, 'A', 30);
  const c = accepted(12, 'A1', 31);
  const initial = advanceProgression([c, b, { ...a, verdict: 'TESTING' }], history);
  expect(initial.pending).toEqual([10, 11]);
  expect(fetchBoundary(initial)).toBe(9);
  expect(submissionResult(initial, 11)).toBeNull();
  expect(submissionResult(initial, 12).xp).toBe(200);
  const resumed = advanceProgression([c, b, a, a], history, initial);
  expect(resumed).toEqual(advanceProgression([a, b, c], history));
  expect(submissionResult(resumed, 11).xp).toBe(0);
  expect(resumed.totalXP).toBe(400);
  expect(streaksFromMasks(resumed.dayMasks)).toEqual({ activeDays: 3, currentStreak: 3, longestStreak: 3 });
  expect(advanceProgression([c], history, resumed)).toEqual(resumed);
  expect(initial.pending).toEqual([10, 11]);
});

test('legacy profiles build a checkpoint and keep registration and awards', () => {
  const data = { userStatus: [accepted(1, 'Z')], userRating: history, userInfo: { handle: 'Hunter', rating: 1200 } };
  const previous = { hunterLevel: 95, achievements: ['Veteran'], metadata: { registeredAt: '2025-01-01' } };
  const profile = computeHunterProfile(data, previous);
  expect(profile.metadata.registeredAt).toBe(previous.metadata.registeredAt);
  expect(profile.achievements).toEqual(previous.achievements);
  expect(profile.problemsDefeated).toBe(1);
  const replay = computeHunterProfile({ ...data, userStatus: [] }, profile, {}, profile.progression);
  expect(replay.progression).toEqual(profile.progression);
  expect(replay.manaPower).toBe(profile.manaPower);
  expect(replay.hunterLevel).toBe(profile.hunterLevel);
});

test('rated rewards follow rating at submission and respect caps, unrated problems and failures', () => {
  expect([rewardXP(800, 3000), rewardXP(1600, 1600), rewardXP(3200, 800), rewardXP(null, 1000)]).toEqual([10, 100, 500, 25]);
  const state = advanceProgression([{ ...accepted(1, 'A'), verdict: 'TIME_LIMIT_EXCEEDED' }], []);
  expect(state.totalXP).toBe(0);
  expect(submissionResult(state, 1)).toMatchObject({ verdict: 'TIME_LIMIT_EXCEEDED', xp: 0 });
});

test('paged fetch stops at checkpoint without processing older rows', async () => {
  const all = Array.from({ length: 250 }, (_, i) => accepted(250 - i, 'C'));
  const fetch = jest.fn(async (_, { from, count }) => all.slice(from - 1, from - 1 + count));
  const rows = await fetchUserStatus('hunter', 147, fetch);
  expect(rows.length).toBe(103);
  expect(rows.at(-1).id).toBe(148);
  expect(fetch).toHaveBeenCalledTimes(2);
});

test('bounded receipts age out without losing solved bits or re-awarding XP', () => {
  const rows = Array.from({ length: 80 }, (_, i) => accepted(i + 1, 'C'));
  const state = advanceProgression(rows, history);
  expect(state.recent).toHaveLength(64);
  expect(state.totalXP).toBe(200);
  expect(submissionResult(state, 1)).toEqual({ status: 'OUTSIDE_RECENT_HISTORY' });
  expect(submissionResult(state, 80).xp).toBe(0);
});

test('a first 800 in a new difficulty bucket cannot spike level or Mana', () => {
  const data = {
    userInfo: { handle: 'Hunter', rating: 1200 },
    userRating: history,
    userStatus: [accepted(1, 'A')]
  };
  const original = computeHunterProfile(data);
  const easy = { ...accepted(2, 'B', 31), problem: { contestId: 1, index: 'B', rating: 800 } };
  const after = computeHunterProfile({ ...data, userStatus: [easy] }, original, {}, original.progression);
  // The old entropy-based level formula would massively reward a new bucket.
  expect(after.problemDiversityScore - original.problemDiversityScore).toBeGreaterThan(20);
  expect(after.hunterLevel - original.hunterLevel).toBeLessThanOrEqual(1);
  expect(after.hunterLevel).toBeGreaterThanOrEqual(original.hunterLevel);
  expect(after.progression.totalXP - original.progression.totalXP).toBe(50);
  // Default Mana scale: 50 XP plus one coverage slot, one active day and
  // minimal combat proficiency is a small change, not a 175-point jump.
  expect(after.manaPower - original.manaPower).toBeGreaterThanOrEqual(0);
  expect(after.manaPower - original.manaPower).toBeLessThanOrEqual(6);
  expect(after.peakManaPower - original.peakManaPower).toBeLessThanOrEqual(6);
  const replay = computeHunterProfile({ ...data, userStatus: [easy] }, after, {}, after.progression);
  expect(replay.hunterLevel).toBe(after.hunterLevel);
  expect(replay.manaPower).toBe(after.manaPower);
  expect(replay.progression.totalXP).toBe(after.progression.totalXP);
  const rebuilt = computeHunterProfile({ ...data, userStatus: [...data.userStatus, easy] });
  expect(after.hunterLevel).toBe(rebuilt.hunterLevel);
  expect(after.manaPower).toBe(rebuilt.manaPower);
});

test('recalibration drops a legacy inflated level without resetting combat history or XP', () => {
  const data = { userInfo: { handle: 'Hunter', rating: 1200 }, userRating: history, userStatus: [accepted(1, 'A')] };
  const correct = computeHunterProfile(data);
  const legacy = { ...correct, hunterLevel: 90, metadata: { ...correct.metadata, engineVersion: '1.1.0' } };
  const migrated = computeHunterProfile(data, legacy);
  expect(migrated.hunterLevel).toBe(correct.hunterLevel);
  expect(migrated.progression.totalXP).toBe(correct.progression.totalXP);
  expect(migrated.monsterDistribution).toEqual(correct.monsterDistribution);
});

test('large easy-problem histories still gain at most one level per first solve', () => {
  const data = { userInfo: { handle: 'Hunter', rating: 800 }, userRating: [], userStatus: [] };
  let profile = computeHunterProfile(data);
  for (let id = 1; id <= 250; id++) {
    const sub = { ...accepted(id, 'A', id + 10), problem: { contestId: id, index: 'A', rating: 800 } };
    const next = computeHunterProfile({ ...data, userStatus: [sub] }, profile, {}, profile.progression);
    expect(next.hunterLevel - profile.hunterLevel).toBeGreaterThanOrEqual(0);
    expect(next.hunterLevel - profile.hunterLevel).toBeLessThanOrEqual(1);
    expect(next.manaPower - profile.manaPower).toBeGreaterThanOrEqual(0);
    expect(next.manaPower - profile.manaPower).toBeLessThanOrEqual(9);
    expect(next.peakManaPower - profile.peakManaPower).toBeLessThanOrEqual(9);
    profile = next;
  }
  expect(profile.progression.totalXP).toBe(25000);
});

test('Mana-only upgrade retains the existing level model, checkpoint and XP', () => {
  const data = {
    userInfo: { handle: 'Hunter', rating: 1200 },
    userRating: history,
    userStatus: [accepted(1, 'A')]
  };
  const baseline = computeHunterProfile(data);
  const previous = {
    ...baseline,
    hunterLevel: baseline.hunterLevel + 1, // held level after an earlier decay
    manaPower: baseline.manaPower + 100, // inflated former entropy calculation
    metadata: { ...baseline.metadata, engineVersion: '1.2.0' }
  };
  const migrated = computeHunterProfile({ ...data, userStatus: [] }, previous, {}, previous.progression);
  expect(migrated.metadata.engineVersion).toBe('1.2.1');
  expect(migrated.hunterLevel).toBe(previous.hunterLevel);
  expect(migrated.manaPower).toBe(baseline.manaPower);
  expect(migrated.progression).toEqual(baseline.progression);
});

test('read-only solve hints distinguish letter and exact variant keys', () => {
  const state = advanceProgression([accepted(1, 'A'), accepted(2, 'A1')], history);
  const before = structuredClone(state);
  expect(knownSolvedProblem(null, 1, 'A')).toBeNull();
  expect(knownSolvedProblem(state, 1, 'A')).toBe(true);
  expect(knownSolvedProblem(state, 1, 'B')).toBe(false);
  expect(knownSolvedProblem(state, 1, 'A1')).toBe(true);
  expect(knownSolvedProblem(state, 1, 'A2')).toBe(false);
  expect(knownSolvedProblem(state, 2, 'A')).toBe(false);
  expect(state).toEqual(before);
});
