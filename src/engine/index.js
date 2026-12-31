import { advanceProgression, streaksFromMasks } from './progression.js';
import { affinitiesFromTags } from './skillAffinities.js';
import { computeHunterRank } from './hunterRank.js';
import { computeCombatProficiency } from './combatProficiency.js';
import { computeProblemDiversity, computeLevelDiversity } from './problemDiversity.js';
import { computeHighestConsistentDifficulty } from './highestConsistentDifficulty.js';
import { computeContestExperience } from './contestExperience.js';
import { computeHunterLevel } from './hunterLevel.js';
import { computeManaPower } from './manaPower.js';
import { CURRENT_ENGINE_VERSION, isCompatibleProgressionEngine } from './engineVersion.js';

/**
 * Computes a full Hunter Profile from raw collected data.
 * This is a pure function.
 *
 * @param {object} collectedData - { userInfo, userStatus, userRating }
 * @param {object} previousProfile - Optional previous profile for incremental updates/decay
 * @param {object} config - System configuration (weights, thresholds, etc.)
 * @returns {object} Hunter Profile
 */
export function computeHunterProfile(collectedData, previousProfile = null, config = {}, checkpoint = null, progressionOverride = null) {
  const { userInfo, userStatus, userRating } = collectedData;

  const hunterRank = computeHunterRank(userInfo);
  const progression = progressionOverride || advanceProgression(userStatus, userRating || [], checkpoint);
  // A deliberate full rebuild recalculates historical score but must not erase
  // an already committed supplemental notification that has not been seen yet.
  if (!checkpoint && !progressionOverride && previousProfile?.progression?.difficultyReceipts) {
    progression.difficultyReceipts = previousProfile.progression.difficultyReceipts
      .filter(receipt => receipt.at > Math.floor(Date.now() / 1000) - 30 * 86400);
  }
  const monsterDistribution = progression.distribution;
  const problemsDefeated = Object.values(monsterDistribution).reduce((sum, n) => sum + n, 0);
  const combatProficiency = computeCombatProficiency(monsterDistribution);
  const { activeDays, currentStreak, longestStreak } = streaksFromMasks(progression.dayMasks);
  const problemDiversityScore = computeProblemDiversity(monsterDistribution);
  // Entropy remains a descriptive profile statistic, not a progression input.
  // A single new difficulty bucket must not spike either level or Mana Power.
  const sustainedDiversityScore = computeLevelDiversity(monsterDistribution);
  
  const hcdThreshold = config.highestConsistentDifficultyThreshold || 10;
  const highestConsistentDifficulty = computeHighestConsistentDifficulty(monsterDistribution, hcdThreshold);
  
  // Highest Monster Defeated is simply the max rating solved
  const ratings = Object.keys(monsterDistribution).filter(k => k !== 'unrated').map(k => parseInt(k, 10));
  const highestMonsterDefeated = ratings.length > 0 ? Math.max(...ratings) : 0;

  const contestExperienceScore = progressionOverride ? previousProfile.contestExperienceScore : computeContestExperience(userRating);
  const contestsParticipated = progressionOverride ? previousProfile.contestsParticipated : (userRating ? userRating.length : 0);

  const rawTagCounts = progression.tags;
  const skillAffinities = affinitiesFromTags(rawTagCounts);
  const xpBonus = 10 * progression.totalXP / (10000 + progression.totalXP);

  // Recalibrate a profile once on an engine upgrade instead of allowing an
  // inflated legacy level/decay floor to persist indefinitely.
  const sameLevelModel = isCompatibleProgressionEngine(previousProfile?.metadata?.engineVersion);
  const prevLevel = sameLevelModel ? previousProfile.hunterLevel : 0;

  const currentRating = userInfo.rating || 0;
  const maxRating = userInfo.maxRating || userInfo.rating || 0;

  const levelInputs = {
    xpBonus,
    rating: currentRating,
    problemDiversityScore: sustainedDiversityScore,
    contestExperienceScore,
    activeDays,
    combatProficiency,
    previousHunterLevel: prevLevel
  };
  // Replaying the same inputs must not apply the decay floor a second time.
  const levelTarget = computeHunterLevel({ ...levelInputs, previousHunterLevel: 0 }, config);
  const previousTarget = previousProfile?.progression?.levelTarget;
  // Gains cannot lower a held level after an earlier rating-related decay.
  const hunterLevel = sameLevelModel && Number.isFinite(previousTarget) && levelTarget >= previousTarget
    ? Math.max(prevLevel, levelTarget)
    : computeHunterLevel(levelInputs, config);
  progression.levelTarget = levelTarget;

  const manaPower = computeManaPower({
    xpBonus,
    rating: currentRating,
    combatProficiency,
    contestExperienceScore,
    problemDiversityScore: sustainedDiversityScore,
    activeDays
  }, config);

  const peakManaPower = computeManaPower({
    xpBonus,
    rating: maxRating,
    combatProficiency,
    contestExperienceScore,
    problemDiversityScore: sustainedDiversityScore,
    activeDays
  }, config);

  return {
    progression,
    handle: userInfo.handle.toLowerCase(),
    hunterRank,
    currentRating,
    hunterLevel,
    manaPower,
    peakManaPower,
    combatProficiency,
    problemsDefeated,
    highestMonsterDefeated,
    highestConsistentDifficulty,
    problemDiversityScore,
    contestExperienceScore,
    contestsParticipated,
    activeDays,
    currentStreak,
    longestStreak,
    monsterDistribution,
    skillAffinities,
    rawTagCounts,
    combatRecord: {
      monsterDistribution,
      tagDistribution: rawTagCounts
    },
    achievements: previousProfile ? previousProfile.achievements : [],
    metadata: {
      lastSubmissionId: progression.lastSubmissionId,
      lastContestId: progressionOverride ? previousProfile.metadata.lastContestId : getLatestContestId(userRating),
      lastUpdated: progressionOverride ? previousProfile.metadata.lastUpdated : new Date().toISOString(),
      ...(previousProfile?.metadata?.lastManualRefreshAt && { lastManualRefreshAt: previousProfile.metadata.lastManualRefreshAt }),
      engineVersion: CURRENT_ENGINE_VERSION,
      registeredAt: previousProfile ? previousProfile.metadata.registeredAt : new Date().toISOString()
    }
  };
}

function getLatestContestId(userRating) {
  if (!userRating || userRating.length === 0) return 0;
  return Math.max(...userRating.map(r => r.contestId));
}

// Recompute from the already verified checkpoint and existing profile stats.
// No Codeforces user.info, user.status or user.rating request is required.
export function profileAfterDifficultyReconciliation(previous, progression, config = {}) {
  const userInfo = {
    handle: previous.handle, rating: previous.currentRating,
    maxRating: previous.hunterRank?.rating, maxRank: previous.hunterRank?.rank
  };
  return computeHunterProfile({ userInfo, userStatus: [], userRating: [] }, previous, config, null, progression);
}
