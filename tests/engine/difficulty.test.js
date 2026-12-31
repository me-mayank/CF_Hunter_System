import { advanceProgression, knownSolvedProblem, reconcileDifficulties, problemKey, DIFFICULTY_RETENTION_SECONDS } from '../../src/engine/progression.js';
import { computeHunterProfile, profileAfterDifficultyReconciliation } from '../../src/engine/index.js';

const now = 1800000000;
const problem = { contestId: 123, index: 'A', tags: ['math'] };
const row = { id: 1, verdict: 'OK', problem, creationTimeSeconds: now - 60 };
const history = [{ ratingUpdateTimeSeconds: now - 200, newRating: 1200 }];

test('fresh unrated first solve marks membership immediately; reconciliation uses frozen rating, not current rating', () => {
  const first = advanceProgression([row], history, null, now);
  expect(first.totalXP).toBe(10);
  expect(knownSolvedProblem(first, 123, 'A')).toBe(true);
  expect(first.distribution).toEqual({ unrated: 1 });
  const second = advanceProgression([{ ...row, id: 2 }], history, first, now);
  expect(second.totalXP).toBe(10);
  expect(second.pendingDifficulties).toHaveLength(1);
  const metadata = new Map([[problemKey(problem), { rating: 1600, tags: ['dp'], observedAt: now + 60 }]]);
  const { state, receipts } = reconcileDifficulties(second, metadata, now + 60);
  expect(state.totalXP).toBe(200);
  expect(state.distribution).toEqual({ 1600: 1 });
  expect(state.tags).toEqual({ dp: 1 });
  expect(state.pendingDifficulties).toBeUndefined();
  expect(receipts[0]).toMatchObject({ id: 1, xp: 190, totalXP: 200, rating: 1600 });
  expect(reconcileDifficulties(state, metadata, now + 120)).toEqual({ state, receipts: [] });
});

test('permanently unrated problem falls back to 25 XP at cutoff; old imported solves never generate pending rows', () => {
  const first = advanceProgression([row], history, null, now);
  const expires = row.creationTimeSeconds + DIFFICULTY_RETENTION_SECONDS;
  expect(reconcileDifficulties(first, new Map(), expires - 1).receipts).toEqual([]);
  const done = reconcileDifficulties(first, new Map(), expires);
  expect(done.state.totalXP).toBe(25);
  expect(done.state.pendingDifficulties).toBeUndefined();
  expect(done.receipts[0]).toMatchObject({ xp: 15, rating: null });
  const historical = advanceProgression([row], history, null, expires);
  expect(historical.totalXP).toBe(25);
  expect(historical.pendingDifficulties).toBeUndefined();
});

test('reconciliation computes derived stats without fetching user info or history and preserves sync clock', () => {
  const state = advanceProgression([row], history, null, now);
  const previous = computeHunterProfile({ userInfo: { handle: 'hunter', rating: 1200 }, userStatus: [], userRating: history }, null, {}, state);
  const done = reconcileDifficulties(state, new Map([[problemKey(problem), { rating: 1600, observedAt: now }]]), now);
  const profile = profileAfterDifficultyReconciliation(previous, done.state);
  expect(profile.problemsDefeated).toBe(1);
  expect(profile.combatProficiency).toBe(25);
  expect(profile.highestMonsterDefeated).toBe(1600);
  expect(profile.metadata.lastUpdated).toBe(previous.metadata.lastUpdated);
  expect(profile.contestExperienceScore).toBe(previous.contestExperienceScore);
});

test('queued and pretests-passed verdicts remain pending until the official final verdict', () => {
  const first = advanceProgression([{ ...row, verdict: 'IN_QUEUE' }, { ...row, id: 2, verdict: 'PRETESTS_PASSED' }], history, null, now);
  expect(first.pending).toEqual([1, 2]);
  expect(first.totalXP).toBe(0);
  const final = advanceProgression([row, { ...row, id: 2, verdict: 'OK' }], history, first, now);
  expect(final.pending).toEqual([]);
  expect(final.totalXP).toBe(10);
  expect(final.pendingDifficulties).toHaveLength(1);
});
