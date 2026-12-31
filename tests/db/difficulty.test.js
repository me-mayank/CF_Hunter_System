import { MongoMemoryServer } from 'mongodb-memory-server';
import { config } from '../../src/config/index.js';
import { connectDB, disconnectDB } from '../../src/db/connection.js';
import { getHunterForSync, saveCheckpoint } from '../../src/db/repositories/hunter.repository.js';
import { Hunter } from '../../src/db/models/Hunter.model.js';
import { PendingProblem } from '../../src/db/models/PendingProblem.model.js';
import { computeHunterProfile } from '../../src/engine/index.js';
import { processDifficultyJob } from '../../src/jobs/reconcileDifficulty.job.js';
import { jest } from '@jest/globals';

let server;
beforeAll(async () => {
  server = await MongoMemoryServer.create();
  config.mongoUri = server.getUri();
  await connectDB();
  await Promise.all([Hunter.init(), PendingProblem.init()]);
});
afterAll(async () => { await disconnectDB(); await server?.stop(); });

test('shared lookup reconciles multiple hunters once and preserves checkpoints across retry', async () => {
  const now = Math.floor(Date.now() / 1000);
  const problem = { contestId: 123, index: 'A', tags: [] };
  for (const [handle, rating] of [['a', 1200], ['b', 1600]]) {
    const profile = computeHunterProfile({
      userInfo: { handle, rating },
      userStatus: [{ id: 1, verdict: 'OK', problem, creationTimeSeconds: now - 10 }],
      userRating: [{ ratingUpdateTimeSeconds: now - 100, newRating: rating }]
    });
    await saveCheckpoint(profile, null);
  }
  const fetchCatalog = jest.fn(async () => ({ problems: [{ ...problem, rating: 1600 }] }));
  expect(await processDifficultyJob({ now, fetchCatalog })).toEqual({ checked: 1, reconciled: 2 });
  expect(fetchCatalog).toHaveBeenCalledTimes(1);
  for (const [handle, xp] of [['a', 200], ['b', 100]]) {
    const hunter = await getHunterForSync(handle);
    expect(hunter.progression.totalXP).toBe(xp);
    expect(hunter.progression.pendingDifficulties).toBeUndefined();
    expect(hunter.progression.difficultyReceipts[0].xp).toBe(xp - 10);
    expect(hunter.combatProficiency).toBe(25);
  }
  expect(await PendingProblem.countDocuments()).toBe(0);
  expect(await processDifficultyJob({ now: now + 100, fetchCatalog })).toEqual({ checked: 0, reconciled: 0 });
  expect(fetchCatalog).toHaveBeenCalledTimes(1);
});
