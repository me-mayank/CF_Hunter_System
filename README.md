# Hunter Engine Backend

The Hunter Engine backend is a pure Node.js service that connects to the Codeforces API, pulls competitive programming history, and transforms it into gamified RPG metrics (Hunter Level, Mana Power, Combat Proficiency, etc.).

## Stack
- **Node.js (ES Modules)**
- **Express** (API routes and SSE)
- **Mongoose** (MongoDB Atlas M0 for storage)
- **BullMQ / Redis** (Background job queue)
- **Jest** (Unit & Integration tests)

## Prerequisites
- Node.js (v18+ recommended)
- A Redis instance (for BullMQ, either installed locally or a cloud URL)
- A MongoDB Atlas connection string

## Setup

1. Install dependencies:
   ```bash
   npm install
   ```

2. Configure environment:
   Copy `.env.example` to `.env` and fill in the values:
   ```bash
   cp .env.example .env
   ```
   **Important:** `MONGO_URI` must be a valid MongoDB Atlas connection string (e.g. `mongodb+srv://...`). Local MongoDB is intentionally not supported to ensure strict adherence to M0 constraints.

3. Run Redis:
   Ensure you have a Redis instance running either locally or via a cloud provider (like Upstash or Redis Labs). Update `REDIS_URL` in your `.env` to point to it.

## Running the Application

**Development (with Hot Reload):**
```bash
npm run dev
```

**Production:**
```bash
npm start
```

## Running Tests

The test suite runs against an in-memory MongoDB server, bypassing the Atlas check.
```bash
npm test
```

## API Endpoints

- `GET /healthz` - Health check
- `GET /hunter/:handle` - Get hunter profile. If not found, enqueues a sync job and returns 202.
- `GET /hunter/:handle/status` - Check the sync job status.
- `POST /hunter/:handle/refresh` - Enqueue an incremental refresh job.
- `POST /hunter/:handle/submissions/:id` verifies one registered hunter’s submission. The extension can repeat the same request after a 202 to retrieve its verdict and XP.
- `GET /hunter/:handle/reward-preview/:contestId/:index` - Read-only prior-solve hint and current rating for optimistic XP feedback.
- `GET /hunter/:handle/events` - SSE endpoint to stream job progress.
- `GET /hunter/:handleA/compare/:handleB` - Compare two hunters.

## Engine Architecture

The core gamification logic lives in `src/engine/`. See the [technical design](docs/design.md) for current checkpoint layout, incremental history merge, verified XP, level/Mana calibration, API contracts, limitations and environment/test handoff. The metrics engine has no database or network calls.


## Hunter progression

Registration and the first refresh of a legacy profile build a checkpoint from public Codeforces history. Later jobs fetch newer submission pages and revisit outstanding verdicts; current user info and rating history are still fetched. A first accepted solve earns XP once per problem. A repeat AC can still extend the activity streak. Hunter Level and Mana Power use the verified total internally.

Rated solves earn `round(100 × 2^((problem rating − hunter rating) / 400))`, limited to 10–500 XP. Rating history supplies the hunter’s rating at submission time. The starting rating is 800 and a recent unrated contest problem first awards 10 XP, then reconciles against its published difficulty or finalizes at 25 XP after 30 days. The progression bonus adds `10 × totalXP / (10000 + totalXP)` points to the existing level and mana scores before their 100-point cap and mana scaling.

The engine retains 64 recent verdict receipts per hunter. A checkpoint and its derived profile share a single revision-checked MongoDB update. To reconcile an older rejudge or a changed problem rating, request a full rebuild with `POST /hunter/:handle/refresh?rebuild=1`.

### Delayed difficulty reconciliation (engine 1.2.2)

A verified first AC always sets the solved bit immediately. A recent contest
problem without a difficulty adds a sparse pending record to the hunter's
checkpoint (canonical contest/index key, submission ID, historical hunter
rating, expiry and original tags). Old imported unrated solves get 25 XP directly.
The indexed pending field acts as a problem-to-hunters inverted index;
the separate `PendingProblem` collection caches shared Codeforces metadata.

A low-priority, deduplicated BullMQ sweep runs at minutes 15 and 45. It checks
distinct unresolved keys, with one public problemset snapshot per due sweep
and a four-hour negative cache per problem. At most 50 hunters are reconciled
per sweep, using cached profile statistics and revision-checked atomic
checkpoint writes, without per-user Codeforces calls or history rebuilds.
Completed entries are removed; the shared metadata cache is disposable and
has a TTL for orphan cleanup. The 30-day limit is an application policy
measured from first AC, not a Codeforces guarantee.

`POST /hunter/:handle/submissions/batch` accepts up to 64 distinct IDs and
returns individual receipts / PROCESSING markers with a single checkpoint
read and deduplicated worker job. `GET /hunter/:handle/difficulty-rewards`
returns supplemental receipts for the previous 30 days. These receipts are
not additional full awards. Browser acknowledgement is local; the existing
public handle API has no authentication.

Existing checkpoints stay compatible. Historical first solves already credited
25 XP before the upgrade lack enough metadata for automatic retroactive repair;
an explicit historical rebuild can recalculate them from Codeforces' current
metadata. A rebuild may also recalculate a difficulty published after the
30-day cutoff. No production migration or deployment is implied.
