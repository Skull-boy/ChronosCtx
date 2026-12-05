import { rmSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedToyApi } from "../examples/toy-api/seed.mjs";

type Fixture = Awaited<ReturnType<typeof seedToyApi>>;

let first: Fixture;
let second: Fixture;

beforeAll(async () => {
  first = await seedToyApi();
  second = await seedToyApi();
}, 120_000);

afterAll(() => {
  first?.close();
  second?.close();
  for (const fixture of [first, second]) {
    if (fixture === undefined) continue;
    try {
      rmSync(fixture.home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {
      // Windows can hold a WAL handle briefly.
    }
  }
});

async function rows(fixture: Fixture, sql: string, args: unknown[] = []) {
  const result = await fixture.engine.db.execute({ sql, args });
  return result.rows;
}

async function snapshotIdentity(fixture: Fixture, checkpointId: string) {
  const [row] = await rows(
    fixture,
    `SELECT s.snapshot_hash AS snapshot_hash, s.content_root AS content_root
       FROM checkpoints c JOIN snapshots s ON s.id = c.snapshot_id
      WHERE c.checkpoint_id = ?`,
    [checkpointId],
  );
  if (row === undefined) throw new Error(`checkpoint ${checkpointId} has no snapshot`);
  return {
    snapshotHash: String(row.snapshot_hash),
    contentRoot: String(row.content_root),
  };
}

describe("toy-api seed", () => {
  it("creates the documented shape", () => {
    expect(first.counts).toEqual({
      distinctNodes: 40,
      stateNodes: 80,
      versions: 80,
      branches: 3,
      constraints: 5,
      blockingConstraints: 1,
      edges: 6,
      checkpoints: 6,
      abortedCheckpoints: 1,
      verifiedStateNodes: 18,
    });
  });

  it("spreads state across main and two hypothesis branches", async () => {
    const branchRows = await rows(
      first,
      "SELECT name, head_checkpoint_id FROM branches WHERE project_id = ? ORDER BY name",
      [first.projectId],
    );
    expect(branchRows.map((row) => String(row.name))).toEqual([
      "main",
      "memory-rate-limit",
      "redis-rate-limit",
    ]);

    const mainHead = branchRows.find((row) => String(row.name) === "main")?.head_checkpoint_id;
    const memoryHead = branchRows.find(
      (row) => String(row.name) === "memory-rate-limit",
    )?.head_checkpoint_id;
    expect(String(mainHead)).toBe(first.checkpoints.mainHead);
    expect(String(memoryHead)).toBe(first.checkpoints.memoryHead);
  });

  it("gives a fork point the same content_root as main but a different snapshot_hash", async () => {
    const main = await snapshotIdentity(first, first.checkpoints.mainHead);
    const redis = await snapshotIdentity(first, first.checkpoints.redisForkPoint);
    const memory = await snapshotIdentity(first, first.checkpoints.memoryForkPoint);

    expect(redis.contentRoot).toBe(main.contentRoot);
    expect(memory.contentRoot).toBe(main.contentRoot);
    // Local identity includes version ids; the fork allocated new versions.
    expect(redis.snapshotHash).not.toBe(main.snapshotHash);
    expect(memory.snapshotHash).not.toBe(main.snapshotHash);
  });

  it("leaves the aborted timeline readable and linked to a constraint", async () => {
    const [aborted] = await rows(
      first,
      "SELECT aborted, aborted_by_rewind_id FROM checkpoints WHERE checkpoint_id = ?",
      [first.checkpoints.memoryHead],
    );
    expect(Number(aborted?.aborted)).toBe(1);
    expect(aborted?.aborted_by_rewind_id).toBeNull();

    const [constraint] = await rows(
      first,
      `SELECT failed_approach, from_aborted_checkpoint_id
         FROM negative_constraints
        WHERE project_id = ? AND from_aborted_checkpoint_id = ?`,
      [first.projectId, first.checkpoints.memoryHead],
    );
    expect(String(constraint?.failed_approach)).toContain("circuit breaker");
  });

  it("records one evidence-backed blocking constraint and one project-global constraint", async () => {
    const [blocking] = await rows(
      first,
      `SELECT severity, evidence_kind, evidence_json, branch
         FROM negative_constraints
        WHERE project_id = ? AND severity = 'blocking'`,
      [first.projectId],
    );
    expect(String(blocking?.evidence_kind)).toBe("test_failure");
    expect(String(blocking?.evidence_json)).toContain('"exit_code":1');
    expect(String(blocking?.branch)).toBe("memory-rate-limit");

    const [global] = await rows(
      first,
      "SELECT COUNT(*) AS n FROM negative_constraints WHERE project_id = ? AND branch IS NULL",
      [first.projectId],
    );
    expect(Number(global?.n)).toBe(1);
  });

  it("writes six edges with distinct relations", async () => {
    const edgeRows = await rows(
      first,
      "SELECT rel FROM node_edges WHERE project_id = ? ORDER BY rel",
      [first.projectId],
    );
    expect(edgeRows).toHaveLength(6);
    expect(new Set(edgeRows.map((row) => String(row.rel)))).toEqual(
      new Set(["blocks", "depends_on", "documents", "implements", "related_to", "tests"]),
    );
  });

  it("is deterministic across two fresh homes", async () => {
    expect(second.projectId).toBe(first.projectId);
    expect(second.checkpoints).toEqual(first.checkpoints);
    expect(second.counts).toEqual(first.counts);
    expect(await snapshotIdentity(second, second.checkpoints.mainHead)).toEqual(
      await snapshotIdentity(first, first.checkpoints.mainHead),
    );
  });
});
