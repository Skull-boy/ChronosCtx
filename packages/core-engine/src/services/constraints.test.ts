import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ChronosError,
  type Clock,
  createIdGenerator,
  type IdGenerator,
} from "@chronos-ctx/shared-types";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Database, openDatabase } from "../db/client.js";
import { migrate } from "../db/migrate.js";
import { type Engine, openEngine } from "../engine.js";
import {
  constraintDedupeKey,
  listConstraintsForPath,
  normalizeFailedApproach,
} from "../repositories/constraints.js";
import { insertVerificationEvent } from "../repositories/verification.js";

class TestClock implements Clock {
  public t = Date.UTC(2026, 0, 1);

  public now(): number {
    return this.t;
  }
}

let dir: string | undefined;
let db: Database | undefined;
let engine: Engine;
let ids: IdGenerator;
let projectId: string;
let clock: TestClock;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "chronos-constraints-"));
  db = await openDatabase({ file: join(dir, "chronos.db") });
  await migrate(db);
  clock = new TestClock();
  ids = createIdGenerator({ clock, deterministic: true });
  engine = await openEngine({ database: db, clock, ids, migrate: false });
  projectId = (await engine.projects.create({ slug: "toy-api", name: "Toy API" })).project.id;
});

afterEach(() => {
  engine?.close();
  db?.close();
  db = undefined;
  if (dir) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {
      // Windows can hold a WAL handle briefly.
    }
  }
  dir = undefined;
});

function flag(overrides: Record<string, unknown> = {}) {
  return engine.constraints.flagDeadEnd({
    projectId,
    branch: "main",
    failedApproach: "Do not use jose@4 on Edge",
    failureReason: "Edge runtime rejected the crypto import",
    sourceSurface: "cli",
    ...overrides,
  });
}

describe("dedupe identity", () => {
  it("normalises case and whitespace before hashing the approach", () => {
    expect(normalizeFailedApproach("  Do  NOT\tuse JOSE@4  ")).toBe("do not use jose@4");
  });

  it("keeps branch and node in the key so the same lesson can exist twice", () => {
    const base = { failedApproach: "Use in-process LRU" };
    const main = constraintDedupeKey({ ...base, branch: "main", nodePath: null });
    const feature = constraintDedupeKey({ ...base, branch: "feature", nodePath: null });
    const global = constraintDedupeKey({ ...base, branch: null, nodePath: null });
    const scoped = constraintDedupeKey({ ...base, branch: "main", nodePath: "api/cache" });

    expect(new Set([main, feature, global, scoped]).size).toBe(4);
  });

  it("records a repeated flag once with occurrences=2", async () => {
    const first = await flag();
    clock.t += 1_000;
    const second = await flag({
      failedApproach: "  do  NOT   use JOSE@4 on edge ",
      failureReason: "a second attempt produced the same error",
    });

    expect(first.created).toBe(true);
    expect(first.occurrences).toBe(1);
    expect(second.created).toBe(false);
    expect(second.dedupeHit).toBe(true);
    expect(second.occurrences).toBe(2);
    expect(second.constraint.id).toBe(first.constraint.id);
    expect(second.constraint.failureReason).toBe(first.constraint.failureReason);

    const rows = await engine.constraints.list(projectId);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.occurrences).toBe(2);
    expect(rows[0]?.updatedAt).toBe(clock.now());
  });

  it("separates the same approach on two branches", async () => {
    await engine.projects.fork(projectId, "feature");
    await flag({ failedApproach: "Use a global mutex" });
    await flag({ branch: "feature", failedApproach: "Use a global mutex" });

    const rows = await engine.constraints.list(projectId);
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((row) => row.branch))).toEqual(new Set(["main", "feature"]));
  });

  it("separates project-global from branch-global rows", async () => {
    await flag({ branch: null, failedApproach: "Use a global mutex" });
    await flag({ branch: "main", failedApproach: "Use a global mutex" });
    await flag({ branch: null, failedApproach: "use a GLOBAL mutex" });

    const rows = await engine.constraints.list(projectId);
    expect(rows).toHaveLength(2);
    const global = rows.find((row) => row.branch === null);
    expect(global?.occurrences).toBe(2);
  });

  it("separates the same approach attached to different nodes", async () => {
    await flag({ nodePath: "api/auth", failedApproach: "Reuse the session cookie" });
    await flag({ nodePath: "api/billing", failedApproach: "Reuse the session cookie" });

    const rows = await engine.constraints.list(projectId);
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((row) => row.nodePath))).toEqual(new Set(["api/auth", "api/billing"]));
  });
});

describe("severity is evidence-bound", () => {
  it("downgrades an agent-reported blocking constraint and says why", async () => {
    const result = await flag({ severity: "blocking" });

    expect(result.requestedSeverity).toBe("blocking");
    expect(result.severity).toBe("caution");
    expect(result.promoted).toBe(false);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]?.code).toBe("CONSTRAINT_DOWNGRADED");
    expect(result.constraint.severity).toBe("caution");
  });

  it("keeps blocking for a failing test with a non-zero exit code", async () => {
    const result = await flag({
      severity: "blocking",
      evidenceKind: "test_failure",
      evidence: { command: "pnpm test", exit_code: 1, log_hash: "sha256:abc" },
    });

    expect(result.severity).toBe("blocking");
    expect(result.promoted).toBe(true);
    expect(result.warnings).toEqual([]);
    expect(result.constraint.promotedBy).toBeNull();
  });

  it("downgrades a test failure with a zero exit code", async () => {
    const result = await flag({
      severity: "blocking",
      evidenceKind: "test_failure",
      evidence: { command: "pnpm test", exit_code: 0 },
    });

    expect(result.severity).toBe("caution");
    expect(result.warnings[0]?.code).toBe("CONSTRAINT_DOWNGRADED");
  });

  it("downgrades a build failure without any evidence", async () => {
    const result = await flag({ severity: "blocking", evidenceKind: "build_failure" });
    expect(result.severity).toBe("caution");
    expect(result.warnings).toHaveLength(1);
  });

  it("keeps a user-reported incident blocking only when evidence is attached", async () => {
    const withEvidence = await flag({
      severity: "blocking",
      evidenceKind: "user_reported",
      evidence: { urls: ["https://example.test/incident/42"] },
    });
    expect(withEvidence.severity).toBe("blocking");

    const withoutEvidence = await flag({
      severity: "blocking",
      evidenceKind: "user_reported",
      failedApproach: "Retry the migration on a dirty database",
    });
    expect(withoutEvidence.severity).toBe("caution");
  });

  it("does not downgrade an existing blocking row on a weaker repeat", async () => {
    const first = await flag({
      severity: "blocking",
      evidenceKind: "test_failure",
      evidence: { command: "pnpm test", exit_code: 1 },
    });
    expect(first.severity).toBe("blocking");

    const repeat = await flag({ severity: "blocking" });
    expect(repeat.severity).toBe("blocking");
    expect(repeat.occurrences).toBe(2);
    expect(repeat.warnings).toEqual([]);
  });

  it("asks for promotion instead of silently escalating a repeated caution row", async () => {
    await flag();
    const repeat = await flag({
      severity: "blocking",
      evidenceKind: "test_failure",
      evidence: { command: "pnpm test", exit_code: 1 },
    });

    expect(repeat.severity).toBe("caution");
    expect(repeat.warnings[0]?.message).toContain("constraints promote");
  });

  it("never lets a web surface create a blocking constraint", async () => {
    const result = await flag({
      severity: "blocking",
      evidenceKind: "test_failure",
      evidence: { command: "pnpm test", exit_code: 1 },
      sourceSurface: "claude-web",
    });

    expect(result.severity).toBe("caution");
    expect(result.promoted).toBe(false);
    expect(result.warnings[0]?.message).toContain("web surfaces");
  });

  it("stores evidence as the documented snake_case JSON", async () => {
    const created = await flag({
      evidenceKind: "test_failure",
      evidence: { command: "pnpm test", exit_code: 1, urls: ["https://example.test/log"] },
    });
    const result = await (db as Database).execute({
      sql: "SELECT evidence_json FROM negative_constraints WHERE id = ?",
      args: [created.constraint.id],
    });
    const raw = result.rows[0]?.evidence_json;
    expect(typeof raw).toBe("string");
    expect(JSON.parse(String(raw))).toEqual({
      command: "pnpm test",
      exit_code: 1,
      urls: ["https://example.test/log"],
    });
  });
});

describe("promotion", () => {
  it("promotes a caution constraint with attribution", async () => {
    const flagged = await flag({ severity: "blocking" });
    expect(flagged.severity).toBe("caution");

    clock.t += 5_000;
    const promoted = await engine.constraints.promote(flagged.constraint.id, {
      promotedBy: "user:alice",
    });

    expect(promoted.severity).toBe("blocking");
    expect(promoted.promotedBy).toBe("user:alice");
    expect(promoted.promotedAt).toBe(clock.now());
    expect(promoted.occurrences).toBe(1);
  });

  it("accepts same-project verification evidence and rejects foreign evidence", async () => {
    const other = await engine.projects.create({ slug: "other", name: "Other" });
    const foreign = await insertVerificationEvent(db as Database, {
      id: ids.id("vev"),
      projectId: other.project.id,
      kind: "test_pass",
      exitCode: 0,
      now: clock.now(),
    });
    const local = await insertVerificationEvent(db as Database, {
      id: ids.id("vev"),
      projectId,
      kind: "test_pass",
      exitCode: 0,
      now: clock.now(),
    });
    const flagged = await flag();

    const error = await engine.constraints
      .promote(flagged.constraint.id, {
        promotedBy: "ci:github",
        evidenceEventId: foreign.id,
      })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ChronosError);
    expect((error as ChronosError).code).toBe("EVIDENCE_REQUIRED");

    const promoted = await engine.constraints.promote(flagged.constraint.id, {
      promotedBy: "ci:github",
      evidenceEventId: local.id,
    });
    expect(promoted.severity).toBe("blocking");
  });

  it("reports a missing constraint as CONSTRAINT_NOT_FOUND", async () => {
    const error = await engine.constraints
      .promote("nc_00000000000000000000000000", { promotedBy: "user:alice" })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ChronosError);
    expect((error as ChronosError).code).toBe("CONSTRAINT_NOT_FOUND");
  });

  it("refuses to promote a constraint that is no longer active", async () => {
    const flagged = await flag();
    await (db as Database).execute({
      sql: "UPDATE negative_constraints SET status = 'resolved' WHERE id = ?",
      args: [flagged.constraint.id],
    });

    const error = await engine.constraints
      .promote(flagged.constraint.id, { promotedBy: "user:alice" })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ChronosError);
    expect((error as ChronosError).code).toBe("CONFLICT");
  });

  it("refuses to cite a verification event that does not exist", async () => {
    const flagged = await flag();
    const error = await engine.constraints
      .promote(flagged.constraint.id, {
        promotedBy: "ci:github",
        evidenceEventId: "vev_00000000000000000000000000",
      })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ChronosError);
    expect((error as ChronosError).code).toBe("EVIDENCE_REQUIRED");
  });

  it("requires an attributed promoter", async () => {
    const flagged = await flag();
    const error = await engine.constraints
      .promote(flagged.constraint.id, { promotedBy: "   " })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ChronosError);
    expect((error as ChronosError).code).toBe("INVALID_REQUEST");
  });
});

describe("validation and ordering", () => {
  it("rejects short approaches, long reasons and invalid node paths", async () => {
    const short = await flag({ failedApproach: "x" }).catch((caught: unknown) => caught);
    expect((short as ChronosError).code).toBe("INVALID_REQUEST");

    const long = await flag({ failureReason: "x".repeat(2001) }).catch((caught: unknown) => caught);
    expect((long as ChronosError).code).toBe("INVALID_REQUEST");

    const path = await flag({ nodePath: "../escape" }).catch((caught: unknown) => caught);
    expect((path as ChronosError).code).toBe("PATH_INVALID");
  });

  it("rejects malformed evidence payloads", async () => {
    const exitCode = await flag({ evidence: { exit_code: 1.5 } }).catch(
      (caught: unknown) => caught,
    );
    expect((exitCode as ChronosError).code).toBe("INVALID_REQUEST");

    const urls = await flag({
      evidence: { urls: ["a", "b", "c", "d", "e", "f"] },
    }).catch((caught: unknown) => caught);
    expect((urls as ChronosError).code).toBe("INVALID_REQUEST");
  });

  it("rejects an unknown project, branch or evidence kind", async () => {
    const project = await flag({ projectId: "prj_00000000000000000000000000" }).catch(
      (caught: unknown) => caught,
    );
    expect((project as ChronosError).code).toBe("PROJECT_NOT_FOUND");

    const branch = await flag({ branch: "missing" }).catch((caught: unknown) => caught);
    expect((branch as ChronosError).code).toBe("BRANCH_NOT_FOUND");

    const kind = await flag({ evidenceKind: "vibes" }).catch((caught: unknown) => caught);
    expect((kind as ChronosError).code).toBe("INVALID_REQUEST");
  });

  it("rejects a non-positive listing limit", async () => {
    const error = await engine.constraints
      .list(projectId, { limit: 0 })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ChronosError);
    expect((error as ChronosError).code).toBe("INVALID_REQUEST");
  });

  it("orders blocking first, then the most frequently observed", async () => {
    const repeated = await flag({ failedApproach: "Retry writes during a rewind" });
    await flag({ failedApproach: "Retry writes during a rewind" });
    await flag({ failedApproach: "Retry writes during a rewind" });
    expect(repeated.occurrences).toBe(1);

    const blocking = await flag({
      failedApproach: "Run the migration without a lock",
      severity: "blocking",
      evidenceKind: "test_failure",
      evidence: { command: "pnpm test", exit_code: 1 },
    });
    expect(blocking.severity).toBe("blocking");

    const rows = await engine.constraints.list(projectId);
    expect(rows.map((row) => row.id)).toEqual([blocking.constraint.id, repeated.constraint.id]);
  });

  it("can filter the CLI listing by branch and status", async () => {
    await engine.projects.fork(projectId, "feature");
    await flag({ failedApproach: "First dead end" });
    await flag({ branch: "feature", failedApproach: "Second dead end" });

    const mainRows = await engine.constraints.list(projectId, { branch: "main" });
    expect(mainRows).toHaveLength(1);
    expect(mainRows[0]?.branch).toBe("main");

    const active = await engine.constraints.list(projectId, { status: "active" });
    expect(active).toHaveLength(2);
  });

  it("writes a constraint that the read path inherits for descendants", async () => {
    const created = await flag({
      nodePath: "api/auth",
      failedApproach: "Trust the client-supplied role",
    });

    const inherited = await listConstraintsForPath(db as Database, projectId, "main", "api/auth");
    expect(inherited.map((row) => row.id)).toContain(created.constraint.id);

    const descendant = await listConstraintsForPath(
      db as Database,
      projectId,
      "main",
      "api/auth/session",
    );
    expect(descendant.map((row) => row.id)).toContain(created.constraint.id);

    const unrelated = await listConstraintsForPath(
      db as Database,
      projectId,
      "main",
      "api/billing",
    );
    expect(unrelated.map((row) => row.id)).not.toContain(created.constraint.id);
  });
});
