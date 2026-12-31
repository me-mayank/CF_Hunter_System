import { MongoMemoryServer } from 'mongodb-memory-server';
import { config } from '../../src/config/index.js';
import { connectDB, disconnectDB } from '../../src/db/connection.js';
import { Hunter } from '../../src/db/models/Hunter.model.js';
import { QuestCatalog } from '../../src/db/models/QuestCatalog.model.js';
import { getDailyQuestState } from '../../src/db/repositories/hunter.repository.js';
import { loadQuestCatalog, saveQuestCatalog } from '../../src/db/repositories/questCatalog.repository.js';
import { createCatalogCache } from '../../src/quests/catalog.js';
import { generateDailyQuest } from '../../src/quests/generate.js';

let server;
beforeAll(async () => {
  server = await MongoMemoryServer.create();
  config.mongoUri = server.getUri();
  await connectDB();
  await Promise.all([Hunter.init(), QuestCatalog.init()]);
});
afterAll(async () => { await disconnectDB(); await server?.stop(); });

test('single shared snapshot persists across restart; projected checkpoint excludes unrelated data and never changes hunter', async () => {
  const now = Date.now();
  await Hunter.create({ _id: 'hunter', handle: 'Hunter', currentRating: 1000, metadata: { engineVersion: 'test' },
    progression: { version: 1, solvedMasks: { 1: 1 }, otherProblems: ['[2,null,"A1",null]'], totalXP: 456, recent: [{ id: 1 }] } });
  const fetchCatalog = async () => ({ problems: [
    { contestId: 1, index: 'A', rating: 1000, name: 'Solved' },
    { contestId: 2, index: 'A1', rating: 1000, name: 'Solved exceptional' },
    { contestId: 3, index: 'B', rating: 1000, name: 'Unsolved' }
  ] });
  const cache = createCatalogCache({ load: loadQuestCatalog, save: saveQuestCatalog, fetchCatalog, fetchLadders: async () => ({ 1000: [{ contestId: "3", index: "B", name: "Unsolved", rating: 1000, tags: ["math"] }] }), now: () => now });
  const snapshot = await cache.get();
  const restarted = createCatalogCache({ load: loadQuestCatalog, save: saveQuestCatalog,
    fetchCatalog: async () => { throw new Error('Should not fetch fresh catalog'); }, fetchLadders: async () => { throw new Error('Should not fetch fresh ladder'); }, now: () => now });
  expect(await restarted.get()).toEqual(snapshot);
  expect(await QuestCatalog.countDocuments()).toBe(1);
  const profile = await getDailyQuestState('Hunter');
  expect(profile.progression).toEqual({ version: 1, solvedMasks: { 1: 1 }, otherProblems: ['[2,null,"A1",null]'] });
  expect(profile.metadata).toBeUndefined();
  expect(generateDailyQuest({ handle: 'hunter', date: '2027-01-01', profile, snapshot }).problems.map(p => p.contestId)).toEqual([3]);
  expect((await Hunter.findById('hunter').select('+progression').lean()).progression.totalXP).toBe(456);
  expect(await Hunter.countDocuments()).toBe(1);
});
