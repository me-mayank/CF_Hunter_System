import { jest } from '@jest/globals';

let stored = { handle: 'hunter', hunterLevel: 1, metadata: { registeredAt: '2025-01-01' } };
let submissions = [];
const add = jest.fn();
const fetchUserStatus = jest.fn(async (_handle, id) => submissions.filter(row => row.id > id));
const emitEvent = jest.fn();
jest.unstable_mockModule('../../src/collector/fetchUserStatus.js', () => ({ fetchUserStatus }));
jest.unstable_mockModule('../../src/collector/fetchUserInfo.js', () => ({ fetchUserInfo: async () => ({ handle: 'Hunter', rating: 1200 }) }));
jest.unstable_mockModule('../../src/collector/fetchUserRating.js', () => ({ fetchUserRating: async () => [{ ratingUpdateTimeSeconds: 1, newRating: 1200 }] }));
jest.unstable_mockModule('../../src/db/repositories/hunter.repository.js', () => ({
  getHunterByHandle: async () => stored,
  getHunterForSync: async () => structuredClone(stored),
  getDifficultyReceipts: async () => [],
  getSubmissionState: async handle => handle === 'hunter' ? stored.progression || {} : null,
  getRewardPreviewState: async handle => handle === 'hunter' ? structuredClone(stored) : null,
  getDailyQuestState: async handle => handle === 'hunter' ? structuredClone(stored) : null,
  saveCheckpoint: async profile => { stored = profile; },
  updateLastManualRefresh: jest.fn()
}));
jest.unstable_mockModule('../../src/realtime/sseHub.js', () => ({ addClient: jest.fn(), removeClient: jest.fn(), emitEvent }));
jest.unstable_mockModule('../../src/db/repositories/systemConfig.repository.js', () => ({ getAllConfig: async () => ({}) }));
jest.unstable_mockModule('../../src/jobs/queue.js', () => ({ hunterQueue: { add }, JOB_QUEUES: { HUNTER_JOBS: 'hunter-jobs' } }));

const { processHunterJob } = await import('../../src/jobs/processHunter.job.js');
const { default: router } = await import('../../src/api/routes/hunter.routes.js');
const route = router.stack.find(layer => layer.route?.path === '/hunter/:handle/submissions/:id').route;
async function signal(id, handle = 'Hunter') {
  const res = { statusCode: 200, status(n) { this.statusCode = n; return this; }, json(body) { this.body = body; } };
  await route.stack[0].handle({ params: { id: String(id), handle }, body: { xp: 999999, verdict: 'OK' } }, res, error => { throw error; });
  return res;
}
const problem = { contestId: 1, index: 'A', tags: ['math'], rating: 1600 };

test('submission signal, queued legacy rebuild, receipt, incremental duplicate and replay', async () => {
  expect((await signal('bad')).statusCode).toBe(400);
  expect((await signal(1, 'other')).statusCode).toBe(404);
  expect((await signal(1)).statusCode).toBe(202);
  expect(add).toHaveBeenCalledWith('hunter-jobs', { type: 'SUBMISSION', handle: 'hunter' }, { jobId: 'submissions-hunter' });
  submissions = [{ id: 1, creationTimeSeconds: 100, problem, verdict: 'OK' }];
  const job = { data: add.mock.calls[0][1] };
  const profile = await processHunterJob(job);
  expect(profile.progression).toBeUndefined();
  expect(profile.metadata.registeredAt).toBe('2025-01-01');
  expect((await signal(1)).body).toEqual({ id: 1, status: 'VERIFIED', verdict: 'OK', xp: 200 });
  // The Mana-only upgrade must reuse the 1.2.0 checkpoint.
  stored.metadata.engineVersion = '1.2.0';
  submissions.unshift({ ...submissions[0], id: 2 });
  expect((await signal(2)).statusCode).toBe(202);
  await processHunterJob(job);
  await processHunterJob(job);
  expect(fetchUserStatus.mock.calls.map(([, id]) => id)).toEqual([0, 1, 2]);
  expect((await signal(2)).body.xp).toBe(0);
  expect(stored.progression.totalXP).toBe(200);
  expect(stored.problemsDefeated).toBe(1);
  expect(emitEvent.mock.calls.some(([, , payload]) => payload?.progression)).toBe(false);
});

test('reward preflight reads known solve membership without queueing or granting XP', async () => {
  const previewRoute = router.stack.find(layer => layer.route?.path === '/hunter/:handle/reward-preview/:contestId/:index').route;
  async function preview(contestId, index, handle = 'hunter') {
    const res = { statusCode: 200, status(n) { this.statusCode = n; return this; }, json(body) { this.body = body; } };
    await previewRoute.stack[0].handle({ params: { handle, contestId: String(contestId), index } }, res, error => { throw error; });
    return res;
  }
  stored = { handle: 'hunter', currentRating: 1200 };
  expect((await preview(1, 'A')).body).toEqual({ currentRating: 1200, alreadySolved: null });
  stored.progression = { version: 1, solvedMasks: { 1: 1 }, otherProblems: ['1/B1'], totalXP: 200 };
  const queueCount = add.mock.calls.length;
  expect((await preview(1, 'A')).body).toEqual({ currentRating: 1200, alreadySolved: true });
  expect((await preview(1, 'B')).body.alreadySolved).toBe(false);
  expect((await preview(1, 'A1')).body.alreadySolved).toBe(false);
  expect((await preview(1, 'A', 'other')).statusCode).toBe(404);
  expect((await preview('bad', 'A')).statusCode).toBe(400);
  expect(add.mock.calls).toHaveLength(queueCount);
  expect(stored.progression.totalXP).toBe(200);
});

test('batch endpoint returns each receipt and enqueues a single hunter job', async () => {
  stored = { handle: 'hunter', progression: { lastSubmissionId: 2, pending: [], recent: [{ id: 2, verdict: 'OK', xp: 100 }] } };
  const route = router.stack.find(layer => layer.route?.path === '/hunter/:handle/submissions/batch').route;
  const res = { statusCode: 200, status(n) { this.statusCode = n; return this; }, json(body) { this.body = body; } };
  const before = add.mock.calls.length;
  await route.stack[0].handle({ params: { handle: 'hunter' }, body: { ids: [2, 3, 4, 4] } }, res, error => { throw error; });
  expect(res.body).toEqual([{ id: 2, status: 'VERIFIED', verdict: 'OK', xp: 100 }, { id: 3, status: 'PROCESSING' }, { id: 4, status: 'PROCESSING' }]);
  expect(add.mock.calls.length).toBe(before + 1);
});
