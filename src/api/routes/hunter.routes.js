import { Router } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { getHunterByHandle, getDifficultyReceipts, getSubmissionState, getRewardPreviewState, updateLastManualRefresh } from '../../db/repositories/hunter.repository.js';
import { getActiveJobByHandle, createJob } from '../../db/repositories/hunterJob.repository.js';
import { hunterQueue, JOB_QUEUES } from '../../jobs/queue.js';
import { addClient, removeClient } from '../../realtime/sseHub.js';
import { createDailyQuestHandler } from '../../quests/handler.js';

import { submissionResult, knownSolvedProblem } from '../../engine/progression.js';

const router = Router();
router.get('/hunter/:handle/daily-quest', createDailyQuestHandler());

// Helper to enqueue job safely
async function enqueueRegisterJob(handle) {
  const jobId = uuidv4();
  await createJob({ _id: jobId, handle: handle.toLowerCase(), type: 'REGISTER' });
  await hunterQueue.add(JOB_QUEUES.HUNTER_JOBS, { type: 'REGISTER', handle: handle.toLowerCase(), jobId }, { jobId });
  return jobId;
}

async function enqueueRefreshJob(handle, rebuild) {
  const jobId = uuidv4();
  await createJob({ _id: jobId, handle: handle.toLowerCase(), type: 'REFRESH' });
  await hunterQueue.add(JOB_QUEUES.HUNTER_JOBS, { type: 'REFRESH', handle: handle.toLowerCase(), jobId, rebuild }, { jobId });
  return jobId;
}

router.get('/hunter/:handle', async (req, res, next) => {
  try {
    const { handle } = req.params;
    const profile = await getHunterByHandle(handle);

    if (profile) {
      return res.json(profile);
    }

    const activeJob = await getActiveJobByHandle(handle);
    if (activeJob) {
      return res.status(202).json({
        status: 'PROCESSING',
        jobId: activeJob._id,
        stage: activeJob.stage,
        estimatedTime: 30
      });
    }

    // No profile, no job -> enqueue REGISTER
    const jobId = await enqueueRegisterJob(handle);
    return res.status(202).json({
      status: 'PROCESSING',
      jobId,
      estimatedTime: 30
    });
  } catch (err) {
    next(err);
  }
});

router.get('/hunter/:handle/status', async (req, res, next) => {
  try {
    const { handle } = req.params;
    
    // Check if we have an active job first
    const activeJob = await getActiveJobByHandle(handle);
    if (activeJob) {
      return res.json({
        status: 'PROCESSING',
        jobId: activeJob._id,
        stage: activeJob.stage
      });
    }

    // Then check if we have a profile
    const profile = await getHunterByHandle(handle);
    if (profile) {
      return res.json({ status: 'READY' });
    }

    return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Hunter not found' } });
  } catch (err) {
    next(err);
  }
});

router.post('/hunter/:handle/refresh', async (req, res, next) => {
  try {
    const { handle } = req.params;
    
    const profile = await getHunterByHandle(handle);
    if (!profile) {
      return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Hunter not registered — use GET /hunter/:handle to register first' } });
    }

    const activeJob = await getActiveJobByHandle(handle);
    if (activeJob) {
      return res.status(202).json({
        status: 'PROCESSING',
        jobId: activeJob._id,
        stage: activeJob.stage
      });
    }

    if (profile.metadata && profile.metadata.lastManualRefreshAt) {
      const tenMinsAgo = new Date(Date.now() - 10 * 60 * 1000);
      if (new Date(profile.metadata.lastManualRefreshAt) > tenMinsAgo) {
        return res.status(429).json({ error: { code: 'RATE_LIMITED', message: 'Re-evaluation already requested recently, try again in 10m' } });
      }
    }

    // Set lastManualRefreshAt right now to prevent double clicks
    await updateLastManualRefresh(handle);

    const jobId = await enqueueRefreshJob(handle, req.query.rebuild === '1');
    return res.status(202).json({
      status: 'PROCESSING',
      jobId,
      estimatedTime: 15
    });
  } catch (err) {
    next(err);
  }
});

// Read ahead while a hunter is attempting a problem. This is a cheap
// checkpoint lookup, never an XP award or a Codeforces/history refresh.
router.get('/hunter/:handle/reward-preview/:contestId/:index', async (req, res, next) => {
  try {
    const handle = req.params.handle.toLowerCase();
    const contestId = Number(req.params.contestId);
    const index = req.params.index.toUpperCase();
    if (!/^[a-z0-9_.-]{1,24}$/i.test(handle) || !/^\d+$/.test(req.params.contestId) ||
        !Number.isSafeInteger(contestId) || contestId <= 0 || !/^[A-Z][A-Z0-9]{0,15}$/.test(index)) {
      return res.status(400).json({ error: 'Invalid handle or problem identifier' });
    }
    const profile = await getRewardPreviewState(handle, contestId, index);
    if (!profile) return res.status(404).json({ error: 'Hunter not registered' });
    const checkpoint = profile.progression;
    // Mongo omits an unpopulated nested field in a selective projection.
    // A versioned checkpoint still establishes non-membership in that field.
    const state = checkpoint?.version === 1 ? {
      version: 1,
      solvedMasks: checkpoint.solvedMasks || {},
      otherProblems: checkpoint.otherProblems || []
    } : null;
    return res.json({
      currentRating: Number.isFinite(profile.currentRating) ? profile.currentRating : null,
      alreadySolved: knownSolvedProblem(state, contestId, index)
    });
  } catch (err) {
    next(err);
  }
});

// The browser supplies only an identifier. Verdict, difficulty, history and XP
// all come from Codeforces in the worker. Repeated signals share a hunter job.
// One checkpoint read and at most one deduplicated job for a burst of
// completed verdicts (the extension never supplies authoritative rewards).
router.post('/hunter/:handle/submissions/batch', async (req, res, next) => {
  try {
    const handle = req.params.handle.toLowerCase();
    const ids = [...new Set(Array.isArray(req.body?.ids) ? req.body.ids : [])];
    if (!/^[a-z0-9_.-]{1,24}$/i.test(handle) || !ids.length || ids.length > 64 ||
        ids.some(id => !Number.isSafeInteger(id) || id <= 0)) {
      return res.status(400).json({ error: 'Invalid handle or submission IDs' });
    }
    const state = await getSubmissionState(handle);
    if (!state) return res.status(404).json({ error: 'Register this hunter first' });
    const results = ids.map(id => submissionResult(state, id) || { id, status: 'PROCESSING' });
    if (results.some(result => result.status === 'PROCESSING')) {
      await hunterQueue.add(JOB_QUEUES.HUNTER_JOBS, { type: 'SUBMISSION', handle }, { jobId: 'submissions-' + handle });
    }
    return res.json(results);
  } catch (err) { next(err); }
});

router.post('/hunter/:handle/submissions/:id', async (req, res, next) => {
  try {
    const handle = req.params.handle.toLowerCase();
    const id = Number(req.params.id);
    if (!/^[a-z0-9_.-]{1,24}$/i.test(handle) || !/^\d+$/.test(req.params.id) || !Number.isSafeInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'Invalid handle or submission ID' });
    }
    const state = await getSubmissionState(handle);
    if (!state) return res.status(404).json({ error: 'Register this hunter first' });
    const result = submissionResult(state, id);
    if (result) return res.json(result);
    await hunterQueue.add(JOB_QUEUES.HUNTER_JOBS, { type: 'SUBMISSION', handle }, { jobId: 'submissions-' + handle });
    return res.status(202).json({ status: 'PROCESSING' });
  } catch (err) {
    next(err);
  }
});

router.get('/hunter/:handle/difficulty-rewards', async (req, res, next) => {
  try {
    const handle = req.params.handle.toLowerCase();
    if (!/^[a-z0-9_.-]{1,24}$/i.test(handle)) return res.status(400).json({ error: 'Invalid handle' });
    const receipts = await getDifficultyReceipts(handle);
    if (!receipts) return res.status(404).json({ error: 'Hunter not registered' });
    return res.json(receipts);
  } catch (err) { next(err); }
});

router.get('/hunter/:handle/events', (req, res) => {
  const { handle } = req.params;

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');

  // Send initial connected event
  res.write(`data: ${JSON.stringify({ stage: 'CONNECTED' })}\n\n`);

  addClient(handle, res);

  // Keep-alive ping
  const pingInterval = setInterval(() => {
    res.write(':\n\n'); // SSE comment to keep alive
  }, 15000);

  req.on('close', () => {
    clearInterval(pingInterval);
    removeClient(handle, res);
  });
});

router.get('/hunter/:handleA/compare/:handleB', async (req, res, next) => {
  try {
    const { handleA, handleB } = req.params;
    
    const [profileA, profileB] = await Promise.all([
      getHunterByHandle(handleA),
      getHunterByHandle(handleB)
    ]);

    if (!profileA || !profileB) {
      return res.status(404).json({
        error: {
          code: 'NOT_FOUND',
          message: 'One or both hunters not found or not READY'
        }
      });
    }

    return res.json({
      [profileA.handle]: profileA,
      [profileB.handle]: profileB
    });
  } catch (err) {
    next(err);
  }
});

export default router;
