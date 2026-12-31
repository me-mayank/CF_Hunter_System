# CF Hunter System — Hunter Engine

The backend for [CF Hunter System](https://github.com/me-mayank/CF_Hunter_Extension),
a Codeforces RPG extension. The engine transforms **public Codeforces data**
into authoritative Hunter Rank, Level, Mana Power, Combat Proficiency, skill
affinities, activity and verified first-solve XP.

**Development implementation:** engine model 1.2.2, checkpoint schema 1,
branch `dev/daily-quests` (1 January 2027). Features described here are branch
implementations, not a claim of completed production deployment.

## Architecture

```text
Chrome extension ── REST / SSE ── Express API
                                    │
                 public CF API ← BullMQ / Redis worker
                                    │
                            pure progression engine
                                    │
                        MongoDB Atlas (profile + checkpoint)

Daily Quest request ── shared RAM/catalogue + solved checkpoint
                      └─ ACD Ladders / Codeforces lazy refresh
```

**Stack:** Node.js ES modules, Express, MongoDB Atlas/Mongoose, BullMQ/ioredis,
SSE, node-cron, Jest, Supertest and MongoDB Memory Server.

### Engineering constraints

- **512 MB storage budget:** designed for MongoDB Atlas M0, not raw submission
  archiving. Solved A–Z indices use one bitmask per contest; exceptional keys,
  30-day bit blocks, aggregate counts, pending IDs and bounded receipts retain
  necessary state. Storage also includes profiles, metadata and indexes. Job
  records expire after 48 hours. Measure actual database usage; this is not a
  capacity guarantee for unlimited hunters.
- **Incremental computation:** registration/migration builds the checkpoint;
  later jobs fetch newer or outstanding submission pages. Current user info
  and rating history still refresh. The derived profile and checkpoint use
  a single revision-checked MongoDB write.
- **Optimistic client, authoritative engine:** the reward preview is a read-only
  first-solve hint. The worker independently verifies Codeforces verdicts and
  identity; duplicate AC/replay and non-AC do not award XP. Concurrent signals
  share work; batch verification supports up to 64 distinct IDs.
- **Bounded background work:** worker concurrency 2, retries with backoff,
  conservative Codeforces collector pacing, hourly stale-profile sweep of at
  most five, and low-priority delayed-rating reconciliation. BullMQ completed/
  failed jobs are removed; idle drain/stalled checks use five-minute intervals.
  Monitor Redis commands against the actual selected plan and workload.
- **Read-only Daily Quest generation:** one shared problem catalogue, not per-user
  catalogue/job/progress records, extra XP or Redis generation commands.

## Progression and delayed ratings

Rated first solve:

```text
XP = round(clamp(100 × 2^((problemRating − ratingAtSubmission) / 400), 10, 500))
```

Rating history supplies the hunter's rating at submission (800 before the
first rated contest). Repeat AC may extend activity streaks but grants no
duplicate solve, tags or XP. Verified XP contributes a bounded
`10 × totalXP / (10000 + totalXP)` score bonus to the five-pillar level/Mana
models. Sustained difficulty coverage caps contributions at ten distinct solves
per 100-point bucket from 800–3300; entropy-based descriptive diversity is not
used in level or Mana. Peak Mana substitutes maximum rating into the composite.

For a recent eligible unrated contest problem, the first AC sets solved
membership and awards 10 XP, retaining a sparse pending key, historical
hunter rating, original tags and expiry. Indexed checkpoint keys map shared
problem metadata to affected hunters. A deduplicated low-priority BullMQ
sweep runs at minutes 15 and 45, with at most one Codeforces problemset fetch
per due sweep, four-hour negative cache and at most 50 hunters reconciled per
sweep. It awards only the difference, updates aggregate counts and removes
pending entries in one revision-checked checkpoint write. If unresolved at
30-day policy expiry, final total reward is 25 XP. Older imported unrated first
solves get 25 XP directly. The expiry is measured from submission time, not
a Codeforces guarantee; an outage or backlog can delay cleanup.

The 64 recent ordinary receipts support idempotent verification. Positive
supplemental receipts remain available for 30 days. Resolved shared metadata
is removed when no hunter references it, with a TTL for orphan cleanup.
Older finalized rejudges or rating updates require an explicit historical
rebuild. See the [technical design](docs/design.md) for detailed formulas,
compatibility and checkpoint layout.

## Daily Quest

Up to three distinct checkpoint-unsolved targets aim for R−100, R, R+200,
rounded and clamped individually to **800–2500** (unrated baseline 800).
ACD Ladders is the primary curated source, Codeforces the fallback.
Constructive algorithms, math and number theory receive preference within
each source. Nearby eligible buckets are searched when necessary; exhausted
catalogues can return fewer targets, and tags are not revealed as hints.

One shared QuestCatalog document holds 18 rating bands, at most 100 ACD +
50 Codeforces targets per band (up to 100 CF when no ACD bucket). Tuples retain
contest ID, index, name and a three-bit focus mask. Node.js RAM restores the
snapshot; demand triggers lazy refresh after 24 hours via one in-flight refresh
per process. Bounded sequential ACD calls and one CF problemset fallback
request preserve provider resources. Stale valid data can be served, partial
failures preserve cached buckets, and total failures back off. Quest generation
allows eight concurrent requests per process and returns 503 with Retry-After
when busy/unavailable. A selective indexed read checks the stored rating and
solved membership without registering or syncing a hunter.

**No individual assignment, progress, completion, extra currency or quest XP
is stored in MongoDB/Redis. The quest-generation path adds no Redis commands.**
The browser saves and reuses its current local-day quest and updates it using
ordinary verified AC receipts. A stale checkpoint may miss recent Codeforces
solves. Offline selector benchmarks are not live HTTP/Atlas capacity guarantees.

## API endpoints

| Endpoint | Contract |
| --- | --- |
| `GET /healthz` | Basic service response. |
| `GET /hunter/:handle` | Public profile or 202 registration/process status. |
| `GET /hunter/:handle/status` | READY / PROCESSING or 404. |
| `POST /hunter/:handle/refresh` | Incremental sync; optional `?rebuild=1`, manual cooldown. |
| `GET /hunter/:handle/reward-preview/:contestId/:index` | Current-rating/prior-solve hint, read-only. |
| `POST /hunter/:handle/submissions/:id` | Verify a registered hunter's ID; return receipt, outside-history status or 202. |
| `POST /hunter/:handle/submissions/batch` | Up to 64 distinct positive IDs; per-ID status/receipt, coalesced worker job. |
| `GET /hunter/:handle/difficulty-rewards` | Positive supplemental receipts from the past 30 days. |
| `GET /hunter/:handle/daily-quest?date=YYYY-MM-DD` | Read-only generation; 404 absent hunter, 409 absent checkpoint, 503 unavailable/busy. |
| `GET /hunter/:handle/events` | Handle-scoped SSE progress/profile events. |
| `GET /hunter/:handleA/compare/:handleB` | Compare two available public profiles. |

Interactive [Swagger UI](http://localhost:3000/docs) is available when the
local server is running. See the [API documentation](docs/README.md) and
[OpenAPI contract](docs/swagger.json). The API uses public handles, not
authenticated account ownership; client-supplied rewards are not trusted.
The API-wide rate limiter is 100 requests per 15 minutes, in addition to
collector pacing; it is not per-account authentication.

## Run in an isolated development environment

Use a current compatible Node.js LTS (22.19+ for the installed dependencies),
a separate MongoDB Atlas development database and separate Redis endpoint.
Non-test DB connections require an Atlas `mongodb+srv://` URI; tests can
use local MongoDB Memory Server.

```bash
git clone https://github.com/me-mayank/CF_Hunter_System.git
cd CF_Hunter_System
git switch dev/daily-quests
npm ci
cp .env.example .env
# Edit .env with development-only MONGO_URI and REDIS_URL. Never commit secrets.
npm run dev
```

`npm start` starts the same Node entry point; the dev script does not enable hot
reload. Default PORT is 3000; CF_API_BASE is the public Codeforces API by
default. The checkpoint model version is in `src/engine/engineVersion.js`.

| Mode | Service |
| --- | --- |
| Local | http://localhost:3000 |
| Development (when active) | https://cf-hunter-progression-dev.onrender.com |
| Production | https://cf-hunter-system.onrender.com |

Keep production data, Redis and main branch separate. An isolated development
service may be suspended; use localhost for isolated tests instead.

## Tests and release checks

```bash
npm test -- --runInBand tests/engine tests/jobs/submission.test.js tests/quests
npm test -- --runInBand
NODE_ENV=test node scripts/benchmarkDailyQuests.js
```

Pure engine, worker and quest tests cover first/repeat solves, pending
difficulty, idempotent receipts, checkpoint compatibility, provider failure,
rating bounds and candidate filtering. Full database/API integration requires
MongoDB Memory Server and local listening sockets. The selector benchmark
measures synthetic CPU time and BSON size, not live Atlas/Redis/Render/Codeforces
throughput. Validate real registration/submission, cold-server recovery,
delayed difficulty, queue loads and Atlas/Redis metrics in isolation before
promotion. Deploy the matching engine first, then publish the extension after
manual browser testing.

## Documentation & feedback

- [Engine technical design](docs/design.md)
- [API reference/maintenance](docs/README.md)
- [Extension architecture](https://github.com/me-mayank/CF_Hunter_Extension/blob/dev/daily-quests/CF_Hunter_System_Design.md)
- [Report an engine issue](https://github.com/me-mayank/CF_Hunter_System/issues)

Built by [Mayank Tripathi](https://github.com/me-mayank).
Feedback or bug reports: [mayanktripathi1120@gmail.com](mailto:mayanktripathi1120@gmail.com).
