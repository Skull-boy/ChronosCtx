/**
 * Deterministic seed for the `toy-api` example (roadmap §1.10).
 *
 * The fixture is shared by the integration suite and by anyone who wants a
 * populated database to poke at:
 *
 *   node examples/toy-api/seed.mjs --home /tmp/toy-api
 *
 * It uses a fixed clock and deterministic id generator, so two runs produce the
 * same ids and the same snapshot identities. The file imports the built engine
 * rather than `src/`, which keeps the example honest about what ships:
 * run `pnpm build` first.
 *
 * Shape: 40 distinct node paths, 3 branches, 5 constraints (one blocking, with
 * evidence), 6 checkpoints (one aborted) and 6 edges. Fork branches copy the 20
 * base nodes, so a fork-point checkpoint has the same `content_root` as main
 * but a different `snapshot_hash` — the dual identity from §4.2.1 in one fixture.
 */

import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  createEdge,
  insertVerificationEvent,
  openEngine,
} from "../../packages/core-engine/dist/index.js";
import { createIdGenerator } from "../../packages/shared-types/dist/index.js";

export const TOY_API_SLUG = "toy-api";
export const TOY_API_CLOCK_START = Date.UTC(2026, 0, 1);
export const TOY_API_BRANCHES = {
  main: "main",
  redis: "redis-rate-limit",
  memory: "memory-rate-limit",
};

/** 20 base nodes: architecture, decisions, API and ops. */
const BASE_NODES = [
  [
    "architecture/overview",
    "Service overview",
    "One Node service, Redis for shared limits, Postgres for durable state.",
    "The toy API is a single Node process behind a load balancer. Redis holds rate-limit counters; Postgres holds accounts and audit rows. Every request is authenticated before it reaches a handler.",
  ],
  [
    "architecture/request-pipeline",
    "Request pipeline",
    "Auth, limit, handler, audit — in that order.",
    "Middleware runs auth, then the rate limiter, then the route handler, then the audit writer. The limiter is deliberately before the handler so a rejected request costs no database work.",
  ],
  [
    "decisions/auth-strategy",
    "Auth strategy",
    "Short-lived JWT access tokens with rotating refresh tokens.",
    "Access tokens are RS256 and live 15 minutes. Refresh tokens are opaque, stored hashed, rotated on use, and revoked on password change. A stolen access token has a bounded window.",
  ],
  [
    "decisions/storage-engine",
    "Storage engine",
    "Postgres for durable rows, Redis only for ephemeral counters.",
    "Durable state never lives only in Redis. A Redis flush loses rate-limit windows and caches, not accounts or audit history.",
  ],
  [
    "decisions/rate-limit-window",
    "Rate-limit window",
    "Sliding window in Redis with a sorted set per key.",
    "The sorted-set window gives exact counts at second granularity. It costs more memory than a fixed window, but the product promise is per-second fairness, and the measured p99 stays inside budget.",
  ],
  [
    "auth/jwt-spec",
    "JWT spec",
    "RS256, 15-minute access tokens, `sub` and `scope` claims.",
    "Access tokens carry `sub`, `scope`, `iat` and `exp`. The verifier pins the algorithm, checks `exp` with a 30-second skew, and rejects any token without a known scope.",
  ],
  [
    "auth/rotation-flow",
    "Refresh rotation",
    "Refresh tokens rotate on every use; reuse revokes the family.",
    "A refresh token is single-use. Reuse of a rotated token revokes the whole family and writes an audit row, because reuse usually means the token leaked.",
  ],
  [
    "auth/token-storage",
    "Token storage",
    "Refresh tokens are stored as SHA-256 hashes, never plaintext.",
    "The database stores only a hash and a family id. A database read does not yield a usable refresh token.",
  ],
  [
    "api/rate-limit-policy",
    "Rate-limit policy",
    "100 requests per second per account, 10 per second per IP.",
    "The account limit protects the backend; the IP limit protects the login path. Both are enforced with the same sliding-window primitive.",
  ],
  [
    "api/error-envelope",
    "Error envelope",
    "Every error returns `{ code, message, retryable, details? }`.",
    "The envelope is stable across routes so clients do not parse prose. `retryable` is a boolean, and `details` never contains a stack trace or a token.",
  ],
  [
    "api/pagination",
    "Pagination",
    "Cursor pagination on `(created_at, id)`; no offsets.",
    "Offsets drift under concurrent writes. The cursor is opaque, signed, and bounded to one page size.",
  ],
  [
    "db/schema",
    "Database schema",
    "Accounts, sessions, audit events and API keys.",
    "Audit rows are append-only. Sessions reference an account and a refresh family; deleting an account cascades to sessions but not to audit rows.",
  ],
  [
    "db/migrations",
    "Migrations",
    "Forward-only SQL migrations, applied in one transaction each.",
    "Each migration records its version. A failed migration rolls back and leaves the previous version readable.",
  ],
  [
    "db/indexes",
    "Indexes",
    "Every foreign key is indexed; the audit table is indexed by account and time.",
    "The audit index is `(account_id, created_at DESC)` so the account timeline is a range scan, not a sort.",
  ],
  [
    "tasks/active-sprint",
    "Active sprint",
    "Ship the Redis sliding window and its failure runbook.",
    "The sprint ends when the limiter is behind a feature flag, the runbook is reviewed, and the p99 benchmark is recorded.",
  ],
  [
    "tasks/next-sprint",
    "Next sprint",
    "Evaluate an in-process LRU for hot read paths.",
    "The LRU is a hypothesis, not a decision. It must beat Redis on p99 without making multi-instance behaviour inconsistent.",
  ],
  [
    "ops/deploy-pipeline",
    "Deploy pipeline",
    "Build, test, sign, deploy one region at a time.",
    "A deploy is blocked on green tests and a signed artifact. The pipeline deploys the canary region first and waits for the error-rate window.",
  ],
  [
    "ops/observability",
    "Observability",
    "Structured logs, request ids, and four golden signals.",
    "Every response carries a request id. Dashboards track latency, traffic, errors and saturation; alerts fire on the error-rate window, not on a single spike.",
  ],
  [
    "risks/redis-failure",
    "Redis failure risk",
    "A Redis outage must degrade to a conservative local limit.",
    "If Redis is unreachable the limiter fails closed per process at a lower rate. The API stays up, but throughput drops until Redis returns.",
  ],
  [
    "constraints/known-limits",
    "Known limits",
    "Single-region writes; no cross-region rate-limit coordination.",
    "Cross-region coordination is out of scope for v1. The docs say so instead of implying global fairness.",
  ],
];

/** 12 nodes unique to the Redis hypothesis branch. */
const REDIS_NODES = [
  [
    "redis/client-config",
    "Redis client config",
    "One pooled client, 50 connections, 2-second command timeout.",
    "A command timeout is treated as a limiter failure, not as an allow. The pool is shared across handlers and closed on shutdown.",
  ],
  [
    "redis/connection-pool",
    "Connection pool",
    "Pool size is fixed; waiting is bounded by the command timeout.",
    "Growing the pool on demand hides a saturated server. The pool stays fixed and the timeout surfaces the problem.",
  ],
  [
    "redis/sliding-window",
    "Sliding window",
    "Sorted set keyed by account, scored by request time in milliseconds.",
    "Each request adds a member and trims entries older than the window. The count is the set cardinality, read and written in one Lua script.",
  ],
  [
    "redis/atomic-script",
    "Atomic script",
    "Trim, count, insert and expire in one Lua invocation.",
    "The script returns the remaining budget. Doing this in four round trips would allow a race between the count and the insert.",
  ],
  [
    "redis/cluster-topology",
    "Cluster topology",
    "One primary, one replica, no client-side sharding in v1.",
    "The limiter key includes the account id. Sharding is deferred until a single primary is the measured bottleneck.",
  ],
  [
    "redis/failover-runbook",
    "Failover runbook",
    "Promote the replica, watch the error rate, then re-enable the limiter.",
    "During failover the API uses the local conservative limit. The runbook names the dashboard and the exact flag to flip.",
  ],
  [
    "tests/rate-limit-integration",
    "Rate-limit integration tests",
    "Burst, sustained and boundary cases against a real Redis.",
    "The suite starts a disposable Redis, sends a burst over the limit, and asserts the first rejection and the retry hint. It also checks that the window resets.",
  ],
  [
    "tests/redis-failover",
    "Failover test",
    "Kill the primary and assert the local limit takes over.",
    "The test asserts no request is allowed above the conservative limit while Redis is down, and that normal limits return after promotion.",
  ],
  [
    "benchmarks/rate-limit-p99",
    "Rate-limit benchmark",
    "p99 limiter overhead at 500 and 2,000 rps.",
    "The benchmark records limiter-only latency, not end-to-end latency. The budget is 2 ms p99 at 2,000 rps on the reference host.",
  ],
  [
    "incidents/redis-timeout",
    "Redis timeout incident",
    "A 2-second command timeout caused a 40-second tail.",
    "The client retried inside the request path. The fix was to fail fast and let the local limit handle the outage.",
  ],
  [
    "decisions/redis-key-format",
    "Redis key format",
    "`rl:{account}:{window}` with a hash tag for cluster safety.",
    "The hash tag keeps the key on one slot when cluster mode arrives. The format is documented before sharding, not after.",
  ],
  [
    "tasks/redis-rollout",
    "Redis rollout",
    "Feature-flag the limiter by account cohort.",
    "Rollout starts at 1%, then 10%, then 100%, with the error-rate window as the gate. The flag is removed after two clean weeks.",
  ],
];

/** 8 nodes unique to the in-process LRU hypothesis branch. */
const MEMORY_NODES = [
  [
    "memory/lru-design",
    "LRU design",
    "A bounded map with hit-rate and eviction counters.",
    "The cache stores rendered account summaries. Entries are keyed by account and version; a write invalidates the key instead of updating it.",
  ],
  [
    "memory/eviction-policy",
    "Eviction policy",
    "Evict least-recently-used, then oldest-inserted as a tie-break.",
    "The tie-break makes eviction deterministic under tests. The cache never evicts an entry that a request is currently reading.",
  ],
  [
    "memory/size-budget",
    "Size budget",
    "256 MB per process, measured after serialization.",
    "The budget is bytes, not entry count, because summaries vary in size. Exceeding it triggers eviction before the next insert.",
  ],
  [
    "memory/concurrency",
    "Concurrency",
    "Reads are lock-free; writes take a short mutex.",
    "The map is only mutated on insert and invalidation. A read returns an immutable value, so it does not block writers.",
  ],
  [
    "tests/lru-unit",
    "LRU unit tests",
    "Hit, miss, eviction order and invalidation.",
    "The tests assert the exact eviction order and that invalidation removes every version of a key.",
  ],
  [
    "benchmarks/memory-hit-rate",
    "Hit-rate benchmark",
    "Replay one hour of account reads at 2,000 rps.",
    "The benchmark reports hit rate and p99. A high hit rate with a worse p99 is a failed hypothesis.",
  ],
  [
    "decisions/lru-vs-redis",
    "LRU vs Redis",
    "Compare p99 and multi-instance consistency before choosing.",
    "The LRU avoids a network hop but cannot coordinate instances. The decision waits for the benchmark and the consistency review.",
  ],
  [
    "tasks/memory-spike",
    "Memory spike",
    "Time-box the LRU to one week and record the result.",
    "The spike ends with a benchmark, a short decision note, and either a rollout task or a negative constraint.",
  ],
];

const VERIFIED_PATHS = new Set([
  "architecture/overview",
  "decisions/auth-strategy",
  "auth/jwt-spec",
  "auth/rotation-flow",
  "api/error-envelope",
  "db/schema",
]);

const CONSTRAINTS = [
  {
    branch: "main",
    nodePath: "api/rate-limit-policy",
    failedApproach: "Increase the connection pool to hide limiter latency",
    failureReason:
      "p99 did not move and Redis CPU stayed saturated; the pool was not the bottleneck",
    severity: "caution",
  },
  {
    branch: "redis-rate-limit",
    nodePath: "redis/connection-pool",
    failedApproach: "Open a new Redis connection per request",
    failureReason: "connection churn exhausted file descriptors at 500 rps and added 3 ms to p50",
    severity: "caution",
  },
  {
    branch: "memory-rate-limit",
    nodePath: "memory/lru-design",
    failedApproach: "Cache the whole response body in process",
    failureReason: "the process OOMs at 2,000 concurrent requests; summaries fit, bodies do not",
    severity: "blocking",
    evidenceKind: "test_failure",
    evidence: { command: "pnpm test:load --concurrency 2000", exit_code: 1 },
  },
  {
    branch: null,
    nodePath: null,
    failedApproach: "Call fsync on every request path",
    failureReason: "adds 4 ms to p50 and blocks the event loop under load",
    severity: "caution",
  },
  {
    branch: "memory-rate-limit",
    nodePath: "memory/eviction-policy",
    failedApproach: "Disable the circuit breaker during load tests",
    failureReason:
      "one Redis timeout took the whole API down instead of degrading to the local limit",
    severity: "caution",
    aborted: true,
  },
];

const EDGES = [
  ["api/rate-limit-policy", "redis/sliding-window", "depends_on"],
  ["redis/atomic-script", "decisions/rate-limit-window", "implements"],
  ["decisions/lru-vs-redis", "memory/lru-design", "documents"],
  ["tests/rate-limit-integration", "api/rate-limit-policy", "tests"],
  ["ops/observability", "benchmarks/rate-limit-p99", "related_to"],
  ["risks/redis-failure", "tasks/redis-rollout", "blocks"],
];

function fixedClock(start) {
  let current = start;
  return {
    now() {
      current += 10;
      return current;
    },
  };
}

function nodeTuple([path, title, summary, content]) {
  return { path, title, summary, content };
}

async function scalar(db, sql, args) {
  const result = await db.execute({ sql, args });
  return Number(result.rows[0]?.n ?? 0);
}

/**
 * Create the fixture. The returned handle keeps the engine open so a caller can
 * query it; call `close()` when done.
 */
export async function seedToyApi(options = {}) {
  const home =
    options.home === undefined ? mkdtempSync(join(tmpdir(), "chronos-toy-api-")) : options.home;
  if (options.home !== undefined) mkdirSync(home, { recursive: true });

  const clock = fixedClock(options.now ?? TOY_API_CLOCK_START);
  const ids = createIdGenerator({ clock, deterministic: true });
  const engine = await openEngine({ home, clock, ids });
  const now = () => clock.now();

  const created = await engine.projects.create({
    slug: TOY_API_SLUG,
    name: "Toy API",
    activeObjective: "Ship a rate limiter that degrades honestly when Redis is unavailable.",
  });
  const projectId = created.project.id;

  const verification = await insertVerificationEvent(engine.db, {
    id: ids.id("vev"),
    projectId,
    kind: "test_pass",
    command: "pnpm test",
    exitCode: 0,
    coveredPaths: [...VERIFIED_PATHS],
    treeHash: "tree:toy-api-main",
    now: now(),
    verifiedBy: "ci:toy-api",
    harness: "vitest",
  });

  async function commitNodes(branch, nodes) {
    for (const tuple of nodes) {
      const node = nodeTuple(tuple);
      const verified = VERIFIED_PATHS.has(node.path);
      await engine.commit.commit({
        projectId,
        branch,
        path: node.path,
        title: node.title,
        summary: node.summary,
        content: node.content,
        sourceSurface: "cli",
        author: "toy-api-seed",
        requestedStatus: verified ? "verified" : "unverified",
        verificationEventId: verified ? verification.id : null,
      });
    }
  }

  async function checkpoint(branch, message, isGreenBuild) {
    const result = await engine.checkpoints.createStateOnly({
      projectId,
      branch,
      message,
      isGreenBuild,
      authorSurface: "cli",
    });
    return result.checkpoint.checkpointId;
  }

  // ── main: 20 nodes, two checkpoints ─────────────────────────────────────
  await commitNodes(TOY_API_BRANCHES.main, BASE_NODES.slice(0, 10));
  const mainEarly = await checkpoint(TOY_API_BRANCHES.main, "main: first slice", false);
  await commitNodes(TOY_API_BRANCHES.main, BASE_NODES.slice(10));
  const mainHead = await checkpoint(TOY_API_BRANCHES.main, "main: green baseline", true);

  // ── redis branch: copy the base, checkpoint the fork point, add 12 ──────
  await engine.projects.fork(projectId, TOY_API_BRANCHES.redis, {
    fromBranch: TOY_API_BRANCHES.main,
    fromCheckpointId: mainHead,
  });
  await commitNodes(TOY_API_BRANCHES.redis, BASE_NODES);
  const redisForkPoint = await checkpoint(TOY_API_BRANCHES.redis, "redis: forked from main", true);
  await commitNodes(TOY_API_BRANCHES.redis, REDIS_NODES);
  const redisHead = await checkpoint(TOY_API_BRANCHES.redis, "redis: sliding window green", true);

  // ── memory branch: copy the base, checkpoint the fork point, add 8 ──────
  await engine.projects.fork(projectId, TOY_API_BRANCHES.memory, {
    fromBranch: TOY_API_BRANCHES.main,
    fromCheckpointId: mainHead,
  });
  await commitNodes(TOY_API_BRANCHES.memory, BASE_NODES);
  const memoryForkPoint = await checkpoint(
    TOY_API_BRANCHES.memory,
    "memory: forked from main",
    true,
  );
  await commitNodes(TOY_API_BRANCHES.memory, MEMORY_NODES);
  const memoryHead = await checkpoint(TOY_API_BRANCHES.memory, "memory: LRU spike", false);

  // The losing timeline is aborted in place; the row stays readable for the
  // audit trail, which is exactly what a rewind would leave behind.
  await engine.db.execute({
    sql: "UPDATE checkpoints SET aborted = 1 WHERE checkpoint_id = ?",
    args: [memoryHead],
  });

  // ── constraints and edges ───────────────────────────────────────────────
  for (const constraint of CONSTRAINTS) {
    const result = await engine.constraints.flagDeadEnd({
      projectId,
      branch: constraint.branch,
      nodePath: constraint.nodePath,
      failedApproach: constraint.failedApproach,
      failureReason: constraint.failureReason,
      evidence: constraint.evidence ?? null,
      evidenceKind: constraint.evidenceKind ?? "agent_reported",
      severity: constraint.severity,
      sourceSurface: "cli",
      fromCheckpointId:
        constraint.branch === null
          ? null
          : constraint.branch === TOY_API_BRANCHES.memory
            ? memoryHead
            : constraint.branch === TOY_API_BRANCHES.redis
              ? redisHead
              : mainHead,
      fromAbortedCheckpointId: constraint.aborted === true ? memoryHead : null,
    });
    if (result.severity !== constraint.severity) {
      throw new Error(
        `constraint "${constraint.failedApproach}" came out ${result.severity}, expected ${constraint.severity}`,
      );
    }
  }

  for (const [fromPath, toPath, rel] of EDGES) {
    await createEdge(engine.db, {
      id: ids.id("edg"),
      projectId,
      fromPath,
      toPath,
      rel,
      origin: "manual",
      now: now(),
    });
  }

  const counts = {
    distinctNodes: await scalar(
      engine.db,
      "SELECT COUNT(DISTINCT path) AS n FROM state_nodes WHERE project_id = ?",
      [projectId],
    ),
    stateNodes: await scalar(
      engine.db,
      "SELECT COUNT(*) AS n FROM state_nodes WHERE project_id = ?",
      [projectId],
    ),
    versions: await scalar(
      engine.db,
      "SELECT COUNT(*) AS n FROM node_versions WHERE project_id = ?",
      [projectId],
    ),
    branches: await scalar(engine.db, "SELECT COUNT(*) AS n FROM branches WHERE project_id = ?", [
      projectId,
    ]),
    constraints: await scalar(
      engine.db,
      "SELECT COUNT(*) AS n FROM negative_constraints WHERE project_id = ?",
      [projectId],
    ),
    blockingConstraints: await scalar(
      engine.db,
      "SELECT COUNT(*) AS n FROM negative_constraints WHERE project_id = ? AND severity = 'blocking'",
      [projectId],
    ),
    edges: await scalar(engine.db, "SELECT COUNT(*) AS n FROM node_edges WHERE project_id = ?", [
      projectId,
    ]),
    checkpoints: await scalar(
      engine.db,
      "SELECT COUNT(*) AS n FROM checkpoints WHERE project_id = ?",
      [projectId],
    ),
    abortedCheckpoints: await scalar(
      engine.db,
      "SELECT COUNT(*) AS n FROM checkpoints WHERE project_id = ? AND aborted = 1",
      [projectId],
    ),
    verifiedStateNodes: await scalar(
      engine.db,
      "SELECT COUNT(*) AS n FROM state_nodes WHERE project_id = ? AND status = 'verified'",
      [projectId],
    ),
  };

  return {
    home,
    projectId,
    slug: TOY_API_SLUG,
    branches: TOY_API_BRANCHES,
    checkpoints: {
      mainEarly,
      mainHead,
      redisForkPoint,
      redisHead,
      memoryForkPoint,
      memoryHead,
    },
    verificationEventId: verification.id,
    counts,
    engine,
    close() {
      engine.close();
    },
  };
}

async function main() {
  const args = process.argv.slice(2);
  const homeIndex = args.indexOf("--home");
  const home = homeIndex === -1 ? undefined : args[homeIndex + 1];
  const fixture = await seedToyApi(home === undefined ? {} : { home });
  const report = {
    home: fixture.home,
    project_id: fixture.projectId,
    slug: fixture.slug,
    branches: fixture.branches,
    checkpoints: fixture.checkpoints,
    counts: fixture.counts,
  };
  fixture.close();
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    process.stderr.write(`toy-api seed failed: ${error instanceof Error ? error.stack : error}\n`);
    process.exitCode = 1;
  });
}
