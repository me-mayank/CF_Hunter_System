import { getDailyQuestState } from '../db/repositories/hunter.repository.js';
import { questCatalog, REFRESH_BACKOFF } from './catalog.js';
import { generateDailyQuest, validQuestDate } from './generate.js';

// Low-priority optional endpoint. Bound the number of concurrent requests so
// a surge cannot consume the entire pool or queue behind a cold catalog.
export function createDailyQuestHandler({ catalog = questCatalog, getState = getDailyQuestState,
  maxConcurrent = 8, now = Date.now } = {}) {
  let active = 0;
  const unavailable = (res, code, seconds = 60) =>
    res.set('Retry-After', String(seconds)).status(503).json({ error: { code } });
  return async (req, res, next) => {
    const handle = req.params.handle.toLowerCase();
    const date = req.query.date;
    res.set('Cache-Control', 'no-store');
    if (!/^[a-z0-9_.-]{1,24}$/i.test(handle) || !validQuestDate(date, now())) {
      return res.status(400).json({ error: { code: 'INVALID_QUEST_REQUEST' } });
    }
    if (active >= maxConcurrent) return unavailable(res, 'QUEST_BUSY');
    active++;
    try {
      const snapshot = await catalog.get();
      if (!snapshot) return unavailable(res, 'CATALOG_UNAVAILABLE', REFRESH_BACKOFF / 1000);
      const profile = await getState(handle);
      if (!profile) return res.status(404).json({ error: { code: 'HUNTER_NOT_REGISTERED' } });
      const quest = generateDailyQuest({ handle, date, profile, snapshot });
      if (!quest) return res.status(409).json({ error: { code: 'CHECKPOINT_NOT_READY' } });
      return res.json(quest);
    } catch (error) {
      return next(error);
    } finally {
      active--;
    }
  };
}
