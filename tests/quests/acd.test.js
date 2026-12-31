import { jest } from '@jest/globals';
import { fetchACDLadders } from '../../src/collector/fetchACDLadders.js';

const response = data => ({ ok: true, json: async () => ({ message: 'Ladder fetched', data }) });
const skipSleep = async () => {};
test('uses the published half-open ACD v2 ranges from 800 through 2500, once per sweep', async () => {
  const fetchImpl = jest.fn(async url => {
    const params = new URL(url).searchParams;
    const rating = Number(params.get('startRating'));
    expect(Number(params.get('endRating'))).toBe(rating + 100);
    expect(new URL(url).pathname).toBe('/api/v2/ladder');
    return response([{ contestId: '123', index: 'A1', name: 'Quality problem', tags: ['math'], rating, frequency: 10 }]);
  });
  const buckets = await fetchACDLadders({ fetchImpl, sleep: skipSleep, now: () => 0 });
  expect(fetchImpl).toHaveBeenCalledTimes(18);
  expect(Object.keys(buckets)[0]).toBe('800');
  expect(Object.keys(buckets).at(-1)).toBe('2500');
  expect(buckets[2500][0].rating).toBe(2500);
  expect(buckets[2500][0].tags).toEqual(['math']);
});

test('stops after two failures and keeps confirmed partial buckets', async () => {
  const fetchImpl = jest.fn().mockResolvedValueOnce(response([]))
    .mockResolvedValueOnce({ ok: false, status: 503 }).mockResolvedValueOnce({ ok: false, status: 503 });
  const result = await fetchACDLadders({ fetchImpl, sleep: skipSleep, warn: () => {}, now: () => 0 });
  expect(result).toEqual({ 800: [] });
  expect(fetchImpl).toHaveBeenCalledTimes(3);
});

test('stops immediately on rate limit, does not spin on an outage, honors sweep deadline', async () => {
  const limited = jest.fn(async () => ({ ok: false, status: 429 }));
  await expect(fetchACDLadders({ fetchImpl: limited, sleep: skipSleep, now: () => 0 })).rejects.toThrow('unavailable');
  expect(limited).toHaveBeenCalledTimes(1);
  const offline = jest.fn(async () => { throw new Error('offline'); });
  await expect(fetchACDLadders({ fetchImpl: offline, sleep: skipSleep, now: () => 0 })).rejects.toThrow('unavailable');
  expect(offline).toHaveBeenCalledTimes(2);
  let time = 0;
  const slow = jest.fn(async () => { time += 900; return response([]); });
  expect(await fetchACDLadders({ fetchImpl: slow, sleep: async ms => { time += ms; }, now: () => time, totalTimeout: 1000, warn: () => {} })).toEqual({ 800: [] });
  expect(slow).toHaveBeenCalledTimes(1);
});
