// Offline, synthetic CPU benchmark. Does not measure Atlas I/O, Render HTTP,
// actual Codeforces latency, or existing XP workloads. No network or Redis.
import { performance } from 'node:perf_hooks';
import mongoose from 'mongoose';
import { buildCatalog } from '../src/quests/catalog.js';
import { generateDailyQuest } from '../src/quests/generate.js';

const now = Date.UTC(2027, 0, 1, 12);
const problems = [];
const ladderBuckets = {};
for (let rating = 800; rating <= 2500; rating += 100) {
  ladderBuckets[rating] = [];
  for (let i = 0; i < 200; i++) {
    problems.push({ contestId: rating * 10 + i, index: i % 5 ? 'A' : 'A1', rating,
      name: 'Practice challenge ' + i + ' at rating ' + rating, tags: [['math'], ['constructive algorithms'], ['number theory'], ['implementation']][i % 4] });
    if (i < 100) ladderBuckets[rating].push({ ...problems.at(-1), contestId: String(problems.at(-1).contestId) });
  }
}
const snapshot = buildCatalog({ problems }, now, { ladderBuckets });
const profile = { currentRating: 1400, progression: { version: 1,
  solvedMasks: Object.fromEntries(Array.from({ length: 500 }, (_, i) => [13000 + i, 1])),
  otherProblems: Array.from({ length: 50 }, (_, i) => JSON.stringify([14000 + i, null, 'A1', null])) } };
const date = '2027-01-01';
const generate = i => generateDailyQuest({ handle: 'hunter-' + i, date, profile, snapshot });
for (let i = 0; i < 1000; i++) generate(i);
console.log('Synthetic catalog:', Object.values(snapshot.buckets).reduce((sum, bucket) => sum + bucket.acd.length + bucket.cf.length, 0), 'problems;',
  mongoose.mongo.BSON.calculateObjectSize({ _id: 'rated-problems-v1', snapshot }), 'BSON bytes (excluding collection index).');
for (const count of [10_000, 50_000, 100_000]) {
  const start = performance.now();
  let selected = 0;
  for (let i = 0; i < count; i++) selected += generate(i).problems.length;
  const elapsed = performance.now() - start;
  if (selected !== count * 3) throw new Error('Unexpected missing test problems');
  console.log(count.toLocaleString(), 'quests:', elapsed.toFixed(1), 'ms;',
    (elapsed / count).toFixed(4), 'ms/quest; selected', selected);
}
