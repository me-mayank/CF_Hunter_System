# Hunter Engine — Technical Design

Implementation reference for `dev/daily-quests`. Engine model
version **1.2.2**; persisted progression schema **1**. Updated 1 January 2027.
This describes branch implementations, not production deployment.
The OpenAPI contract lives in [swagger.json](swagger.json).

## 1. Purpose and ownership

The engine transforms public Codeforces data into a Hunter profile. It alone awards
XP and computes Hunter Rank, Hunter Level, Mana Power, combat proficiency, skill
affinities and activity statistics. The extension may predict an XP reward and
calculate local threat/comparison labels, but cannot write or override any of
these authoritative values. No operation submits code or changes Codeforces data.

```text
Codeforces user.info / user.status / user.rating
                    ↑
             Collector (rate limited)
                    ↑
Express REST → BullMQ / Redis → worker → pure progression + profile engine
                    │                     │
                    │                     └─ revision-checked MongoDB update
                    │                               (profile + checkpoint)
                    └─ SSE stages / receipts → extension
```

- `src/api/routes/hunter.routes.js`: registration, refresh, reward preview,
  single/batched submission signals, delayed-reward receipts, read-only quest
  generation, profile/status/comparison and SSE.
- `src/jobs/processHunter.job.js`: load checkpoint, collect, compute and persist.
- `src/collector/`: public Codeforces requests. Requests within a process are
  paced at a minimum two-second interval.
- `src/engine/`: deterministic metrics and checkpoint advancement, independent
  of database/network access; profile timestamps are generated at computation.
- `src/db/repositories/hunter.repository.js`: MongoDB reads and atomic writes.
- `src/jobs/reconcileDifficulty.job.js`: shared delayed-rating lookup/cache and
  bounded per-sweep checkpoint reconciliation.
- `src/quests/handler.js`, `generate.js`, `catalog.js`, `policy.js`:
  read-only generation, rating/tag policy, shared snapshot and API backpressure.
  `src/collector/fetchACDLadders.js` fetches the curated upstream ladders.
- `src/jobs/queue.js` and `scheduler.js`: REGISTER, REFRESH, SUBMISSION jobs;
  concurrency 2 and three attempts with exponential backoff, a lower-priority DIFFICULTY_RECONCILE job every 30 minutes, plus an hourly
  sweep of up to five profiles not refreshed for 24 hours. BullMQ removes
  completed/failed jobs and uses five-minute stalledInterval/drainDelay settings
  to limit idle command traffic. The quest path does not enqueue a job or issue
  Redis commands. Real Redis consumption depends on workload and must be measured
  against the deployed plan.

## 2. Incremental history merge

### Registration / migration

A new hunter or an older profile without a compatible checkpoint reads their
available public submission history once. The engine derives the checkpoint from
accepted submissions rather than trusting old lossy aggregates or just the old
`metadata.lastSubmissionId`. Registration date and achievements are retained
when rebuilding an existing profile. No raw Codeforces submission payloads are
stored permanently.

Engine versions 1.2.0, 1.2.1 and 1.2.2 share checkpoint format and level model, so a
Mana-only upgrade from 1.2.0 reuses the checkpoint, XP and existing level instead
of recollecting all history. Incompatible legacy calculations are recalibrated,
not protected by an inflated historical level floor.

### Subsequent syncs

1. Read the previous profile, hidden checkpoint and write revision.
2. Determine the fetch boundary: the last processed submission ID, or one less
   than the oldest still-pending ID if that is earlier.
3. Read `user.status` in pages of 100, newest first, stop upon reaching the boundary
   or the end. `user.info` and `user.rating` are still collected for current
   rating and contest/XP attribution; it is the **submission history** that is
   incremental.
4. Sort fetched submissions in ascending ID order and skip already processed
   IDs except those recorded as pending. Deduplicate repeated IDs within a batch.
5. Record unresolved verdicts (missing verdict or TESTING). Defer later accepted
   solves of the same problem until the earlier pending attempt resolves so
   first-solve attribution stays correct. Unrelated problems can advance.
6. For each final accepted submission, mark its active UTC day. Only the first
   accepted solve of a unique problem increments difficulty/tag counts, gives XP
   and contributes to problems defeated. Repeat ACs may extend a streak but earn
   no XP or duplicate problem/skill credit.
7. Recalculate the public profile from the merged state and current rating data.
   Save the profile and checkpoint in one revision-checked MongoDB update;
   concurrent writers cannot overwrite a newer checkpoint. BullMQ retries can
   reload the winner's state. Emit progress/profile events after a successful save.

### Checkpoint representation

Each hunter document uses a lowercase handle as its ID. Hidden `progression`
(version 1) and `revision` fields are excluded from normal profile reads. A
checkpoint looks conceptually like:

```json
{
  "version": 1,
  "lastSubmissionId": 123456789,
  "pending": [],
  "solvedMasks": { "1000": 5 },
  "otherProblems": ["[1000,null,\"A1\",null]"],
  "dayMasks": { "680": 3 },
  "distribution": { "800": 2, "1600": 1 },
  "tags": { "math": 2, "dp": 1 },
  "totalXP": 300,
  "recent": [{ "id": 123456789, "verdict": "OK", "xp": 50 }],
  "levelTarget": 12
}
```

| Field | Representation and role |
|---|---|
| `solvedMasks` | One A–Z bit mask per numeric contest ID. In the example 5 = A and C solved. |
| `otherProblems` | Exact serialized keys for indices such as A1/A2 and nonstandard problem identities; distinguish variants from A. |
| `dayMasks` | 30-bit blocks of UTC epoch days (not calendar months), for unique active days and consecutive streaks. |
| `distribution`, `tags` | Frequency maps of first-solved rated/unrated problems and their normalized tag names. |
| `lastSubmissionId`, `pending` | High-water mark and outstanding work that must be revisited. |
| `totalXP` | Hidden cumulative first-solve reward; no public XP balance. |
| `recent` | Most recent 64 verified verdict receipts, sorted by submission ID. |
| `levelTarget` | Previous whole-level target before the decay hold, so replay does not decay levels again. |
| `pendingDifficulties` | Sparse unresolved recent unrated first ACs: shared key, original ID, rating at submission, original tags and expiry. |
| `difficultyReceipts` | Positive supplemental XP receipts from the past 30 days, pruned during sync/reconciliation and filtered on read. |
| `revision` (document field) | Compare-and-set counter incremented when the whole checkpoint/profile is committed. |

This is compact, not constant space: storage grows with distinct contest keys,
exceptional problem keys, active 30-day blocks, tag/rating buckets and pending
submissions. Recent receipts are bounded at 64. A long history is not stored as
one object per submission. Work per incremental fetch is proportional to the
new/revisited pages; reconstructing streaks scans active-day masks and the
engine still computes aggregates from the merged maps.

### Storage budget and retention

The system is designed for the **512 MB MongoDB Atlas M0 budget** across
profiles, checkpoint state, indexes and operational metadata. No raw
submission history, per-user quest catalogue, or quest completion record
is permanently stored. The indexed pending-difficulty key avoids a duplicate
problem metadata document for each hunter.

| Collection/model | State and retention |
| --- | --- |
| Hunter | Public derived profile plus private checkpoint; one record per lowercase handle, no full submission archive. |
| HunterJob | Registration/refresh job metadata; 48-hour TTL on updatedAt and handle/status index. |
| PendingProblem | Shared temporary problem metadata by key, four-hour negative cache; resolved entries deleted when unreferenced, seven-day orphan TTL. |
| QuestCatalog | One shared bounded snapshot (rated-problems-v1), independent of SystemConfig, no per-user assignments. |
| SystemConfig | Shared progression parameters, not quest state. |

This is a designed constraint, not a hard cap enforced by the code. Long-lived
hunter state grows with users, contests, exceptional solves and activity;
MongoDB indexes and storage overhead matter. Monitor actual Atlas metrics
and Redis commands before claiming any supported user count. The synthetic
selector benchmark measures only CPU/BSON sizing; it does not prove live
server or free-tier capacity.

## 3. Verified progression and XP

Rated first solve:

```text
XP = round(clamp(100 × 2^((problemRating − ratingAtSubmission) / 400), 10, 500))
```

The latest rating-update timestamp at or before submission time determines the
hunter rating, with 800 before the first rated contest. An unrated problem earns
10 guaranteed XP on a recent first AC, followed by difficulty reconciliation or a 25 XP final fallback at expiry. Historical unrated first ACs older than 30 days receive 25 XP directly. Failed submissions and repeat ACs earn zero; there are no XP
penalties. Examples for a hunter rated 1200: an 800-rated first solve earns 50 XP,
1200 earns 100 XP, and 1600 earns 200 XP. The engine independently derives the
verdict, rating, identity and reward from Codeforces.

Hidden verified XP contributes to level and Mana through a bounded bonus:

```text
xpBonus = 10 × totalXP / (10000 + totalXP)
```

The bonus approaches 10 score points; it is not a direct increment of level or
Mana for every submission.

### 3.1 Progression stability

The descriptive `problemDiversityScore` remains entropy + bucket coverage for
display. **Neither Hunter Level nor Mana uses this entropy score.** Their
sustained-diversity input is:

```text
sustainedDiversity = 100 × Σ(min(firstSolvesInBucket, 10)) / (26 × 10)
                     for rated buckets 800, 900, ..., 3300
```

One solve in a new bucket fills just 1/260 of the coverage, rather than suddenly
boosting entropy. Rating is normalized against 4000, active days against 1000,
and combat proficiency against the configurable maximum (default 50000).
Contest experience is the weighted combination of rated contest count (40%),
history span (30%) and peak rating (30%), each normalized to its reference
range. Combat proficiency sums first-solve difficulty weights (800 = 1, 1600 =
25, 2300 = 115; above 2300 the table is extrapolated). Unrated solves do not add
combat weight. The default highest-consistent-difficulty threshold is 10 solves.

| Input | Hunter Level | Mana Power |
|---|---:|---:|
| Rating | 20% | 35% |
| Combat proficiency | 20% | 25% |
| Contest experience | 20% | 15% |
| Sustained diversity | 20% | 15% |
| Active days | 20% | 10% |

- Level: floor the capped weighted score plus XP bonus, with the configured
  previous-level decay floor (default 0.98). Compatible progression retains a
  held level when the target is unchanged or rising. Rating loss, rebuilds or
  incompatible model upgrades can recalibrate the level.
- Mana: round the capped weighted score plus XP bonus times `manaScaleFactor`
  (default 50, upper bound 5000 for that factor).
- Peak Mana: same calculation with the user's maximum Codeforces rating in place
  of their current rating; it is not an independently stored all-time Mana maximum.
- Skill affinity: canonical backend tags implementation, dp, graphs, math, greedy
  and binary search map to Strength, Intelligence, Perception, Magic, Agility and
  Strategy. The extension can use broader tag aliases for problem labels.

Tests exercise gradual level/Mana growth over 250 easy first solves, a new
difficulty bucket after a harder solve, replay idempotence and version migration.
A calibrated test case is not a universal numeric guarantee for all configurations.

## 4. API and reconciliation

| Endpoint | Contract |
|---|---|
| `GET /hunter/:handle` | Cached public profile, or 202 with registration job ID. |
| `GET /hunter/:handle/status` | READY / PROCESSING status or 404. |
| `POST /hunter/:handle/refresh` | Enqueue incremental refresh, coalesce active tracked job; ten-minute manual refresh cooldown. |
| `GET /hunter/:handle/reward-preview/:contestId/:index` | Read-only `{currentRating, alreadySolved}` from a selective checkpoint projection; `alreadySolved` is null when checkpoint absent, false when not recorded, true when found. No queue, award or Codeforces call. |
| `POST /hunter/:handle/submissions/:id` | Accept a registered handle and positive ID; ignore client XP/verdict. Return 202 and coalesce the per-hunter submission sync, or 200 with `{status:"VERIFIED", id, verdict, xp}` or `{status:"OUTSIDE_RECENT_HISTORY"}`. |
| `POST /hunter/:handle/submissions/batch` | JSON body with up to 64 distinct positive integer IDs; one checkpoint lookup, at most one deduplicated submission job, HTTP 200 per-ID status array. |
| `GET /hunter/:handle/difficulty-rewards` | Positive supplemental receipts from the last 30 days, filtered on read. |
| `GET /hunter/:handle/daily-quest?date=YYYY-MM-DD` | Read-only assignment for an initialized checkpoint; up to three 800–2500 targets, no extra XP or state persistence. |
| `GET /hunter/:handle/events` | Handle-scoped SSE stages, readiness and profile updates. |
| `GET /hunter/:handleA/compare/:handleB` | Read the two public profiles. |
| `GET /healthz` | Basic HTTP liveness response (not a full Mongo/Redis dependency health probe). |

A reward preview is a **hint**, not an authoritative first-solve reservation:
another submission or queued job may change the state before the next AC.

The extension displays a locally calculated estimate immediately when possible,
then reconciles with the verified receipt. If the engine is cold or busy, the
extension retries the submission signal; receipt replay cannot award again.
A receipt older than the bounded window returns outside-history status rather
than recreating the award. Successful verification triggers a fresh profile read.

Normal incremental sync does not revisit older finalized submissions for
historical rejudges or problem rating changes. A registered hunter may request
`POST /hunter/:handle/refresh?rebuild=1` (same cooldown) to rebuild from available
history; actual XP and derived profile may change. Pending/receipt retention
and Codeforces availability remain limitations of instant verification.

## 5. Environments and operations

- Development branch: `dev/daily-quests`. Isolated Render development
  service (when active): `https://cf-hunter-progression-dev.onrender.com`. If suspended,
  test against localhost instead; do not change production.
- Production: `https://cf-hunter-system.onrender.com`; do not deploy this branch
  to production or modify `main` during development review.
- Local: `http://localhost:3000`. Install via `npm ci`; copy `.env.example` to
  `.env`, configure `MONGO_URI` for a separate development database and
  `REDIS_URL` for a separate dev queue/Redis endpoint. Never commit credentials.
  Use a compatible Node LTS (22.19+ for installed dependencies) and `npm run dev`.
- API reference: `/docs`; environment variables documented in `.env.example`.
  Engine behavior is versioned in `src/engine/engineVersion.js`.
- The API handles public Codeforces identities, not authenticated account
  ownership. It cannot change Codeforces submissions; no client-supplied XP
  is trusted. Operational rate limiting is 100 API requests per 15 minutes,
  plus collector pacing. Do not describe this as an authentication system.

## 6. Validation and handoff

```bash
npm test -- --runInBand tests/engine tests/jobs/submission.test.js tests/quests
npm test -- --runInBand
```

Engine/worker tests cover first solves, repeat/replayed signals, pending verdicts,
exact variant keys, incremental fetch boundaries, late/stale receipt handling,
malicious client XP, legacy rebuild, stable progression and read-only preflight.
Database/API integration suites require MongoDB Memory Server and local listening
sockets; run them in a suitable development or CI environment.

Before production promotion: validate isolated development deployment against
actual Codeforces history; confirm first registration, one first AC, repeat AC,
WA/TLE, cold server, rejudge rebuild, no duplicated XP/stats and stable level/Mana.
Verify the revision-checked write with concurrent jobs. Keep production data and
branch untouched until the owner has reviewed and authorized promotion.

### Delayed metadata finality

A recent eligible unrated first solve is marked solved immediately, earning
10 XP and recording a sparse pending row with expiry equal to submission
time + 30 days. A deduplicated sweep at minutes 15 and 45 collects distinct
keys from the pending index, checks shared metadata in chunks of 500, and
queries the public problemset at most once for due keys. Unrated misses are
cached for four hours; at most 50 hunters are selected per sweep for atomic
reconciliation. A cached published rating observed before expiry is used;
otherwise the expiry policy finalizes 25 XP total. No per-user history rebuild
or rating-history fetch is needed. Publication time is not guaranteed by
Codeforces; if the worker/backlog is delayed, cleanup is eventual. The pending metadata record and
aggregate reward transition share the existing checkpoint revision CAS; the
separate shared metadata collection is best-effort cache, not the reward
authority. The sparse problem-key index implements inverted lookup without
duplicating a full problem record for every user. A rating discovered within
30 days upgrades the unrated distribution and tag statistics and awards only
the remaining XP using the first-AC hunter rating. At expiry, unresolved
records finalize at 25 total XP and are removed. Supplementary notification
receipts are retained for 30 days for offline recovery and filtered on read;
normal profile refreshes prune old receipts. The original recent receipt
keeps its original 10 XP; if retained, its finalXP field indicates the final
total. A positive supplemental receipt is shaped as id, key, xp (difference),
totalXP (final award for that solve, not the hunter's lifetime total), rating
(nullable at expiry) and at (Unix seconds). Zero-delta resolutions still
remove pending state but are not sent as positive supplemental awards.
Historical unrated imports older than the policy window receive 25 directly;
previously finalized historical solves need a rebuild to reflect later metadata.

## Daily quests (optional, lazy read path)

- `GET /hunter/:handle/daily-quest?date=YYYY-MM-DD`: read-only; one indexed
  hunter lookup projects only current rating, checkpoint version, solved
  masks and exceptional problem keys. Accepts the client's actual local
  calendar date (UTC day plus/minus one). Never registers a hunter, syncs
  submission history, allocates XP, or enqueues a Redis job.
- `QuestCatalog` holds a single shared snapshot with 18 rating buckets
  (800–2500). ACD Ladders v2 is the primary source: one cached, half-open
  API range per bucket, up to 100 curated problems each. Codeforces
  `problemset.problems` provides one shared fallback fetch per refresh,
  up to 50 backup problems per rating (100 when there is no ACD bucket).
  Duplicates are removed. Compact tuples retain contest ID, index, name
  and a three-bit focus mask (constructive algorithms, math, number theory);
  full tags/statistics and raw upstream responses are not persisted.
- The first quest request restores the snapshot into Node.js RAM, and a
  version-1 CF-only snapshot is migrated in place. Refresh lazily after
  24 hours via one in-flight refresh per engine process. The ACD sweep is
  sequential with a 350 ms gap, short per-request timeout, 25-second
  overall budget, rotating first rating and circuit break on outage or
  rate limiting. Serve stale valid data while refreshing; partial source
  failures preserve cached buckets. A total outage backs off for 30
  minutes. No timers, per-user catalogue entries, or background queues.
  The optional catalogue stays separate from `SystemConfig`.
- Generate up to three distinct checkpoint-unsolved problems at the nearest
  available 100-point ratings to R−100, R, R+200, clamped individually to
  800–2500 (unrated baseline 800). At each rating use preferred-tag ACD,
  other ACD, preferred-tag CF, then other CF. Prefer an as-yet unrepresented
  reasoning tag among equally rated candidates. If a rating exhausts
  both sources, search nearby without going below the clamped first
  target or above 2500 / R+400 (rounded). Return fewer if exhausted.
  The last synchronized checkpoint may lag CF; authoritative submission
  verification still decides ordinary XP and first solves. Focus tags
  are not exposed as solution hints to the browser.
- Only eight quest HTTP requests may be in flight per engine process.
  Overload or unavailable catalogue returns 503 with Retry-After. Missing
  hunter returns 404; uninitialized checkpoint returns 409. Individual
  quests and progress are not stored server-side. The response includes date,
  hunter rating, catalogue update timestamp (Unix milliseconds) and at most
  three {contestId, index, name, rating} targets; no focus tags are returned.
  The client saves a device-local date/mode/handle record, reuses it across
  tabs, and clears matching targets using ordinary verified AC receipts.
  Browser locks, retry markers and jitter limit duplicate requests. No quest
  extra XP, streak or currency is computed by the engine.
- Deployment order: engine first, then extension. Offline tests simulate
  both sources and do not contact either API. Run `npm test -- --runInBand`
  against isolated MongoMemoryServer. To measure the selector and synthetic
  snapshot size, run `NODE_ENV=test node scripts/benchmarkDailyQuests.js`
  (not a live HTTP/Atlas/Render throughput test).

ACD v2 public API announcement: https://codeforces.com/blog/entry/123976
Public source schema: https://github.com/i-pranav/ACDLadders/blob/master/backend/src/routes/v2/api/ladder.ts
