import { jest } from '@jest/globals';
import { Hunter } from '../../src/db/models/Hunter.model.js';
import { saveCheckpoint } from '../../src/db/repositories/hunter.repository.js';

afterEach(() => jest.restoreAllMocks());

test('writes aggregates and checkpoint under a single revision and preserves a concurrent manual refresh', async () => {
  const write = jest.spyOn(Hunter.collection, 'updateOne').mockResolvedValue({ matchedCount: 1 });
  const profile = {
    handle: 'hunter', problemsDefeated: 1, progression: { totalXP: 100 },
    metadata: { engineVersion: '1.1.0', lastSubmissionId: 22, lastManualRefreshAt: new Date(0) }
  };
  await saveCheckpoint(profile, { revision: 4 });
  const [filter, update, options] = write.mock.calls[0];
  expect(filter).toEqual({ _id: 'hunter', revision: 4 });
  expect(update.$inc).toEqual({ revision: 1 });
  expect(update.$set).toMatchObject({ problemsDefeated: 1, progression: { totalXP: 100 }, 'metadata.lastSubmissionId': 22 });
  expect(update.$set).not.toHaveProperty('metadata');
  expect(Object.keys(update.$set)).not.toContain('metadata.lastManualRefreshAt');
  expect(options.upsert).toBe(false);
  write.mockResolvedValueOnce({ matchedCount: 0 });
  await expect(saveCheckpoint(profile, { revision: 4 })).rejects.toThrow('Concurrent hunter update');
});
