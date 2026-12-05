import {
  CapsuleService,
  type FreshnessContext,
  findVolatileFields,
  parseCapsule,
  type TreeState,
  verifyCapsuleText,
} from "@chronos-ctx/core-engine";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addEvidence, checkpoint, commitNode, createHarness, type Harness } from "./helpers.js";

let h: Harness;
let earlyCheckpointId: string;
let headCheckpointId: string;
let sideCheckpointId: string;

function exportCapsule(extra: Record<string, unknown> = {}) {
  return new CapsuleService({ db: h.engine.db }).export({
    projectId: h.projectId,
    ...extra,
  } as never);
}

function tree(entries: Record<string, string>): TreeState {
  return new Map(Object.entries(entries));
}

beforeAll(async () => {
  h = await createHarness();
  const event = await addEvidence(h, {
    treeHash: "tree:capsule",
    coveredPaths: ["api"],
  });
  await commitNode(h, {
    path: "api/spec",
    title: "Rate-limit spec",
    summary: "100 requests per second per account.",
    content: "The limiter runs before the handler.",
    requestedStatus: "verified",
    verificationEventId: event.id,
  });
  await commitNode(h, {
    path: "tasks/next",
    summary: "Evaluate an in-process LRU.",
    content: "The LRU is a hypothesis, not a decision.",
  });
  await commitNode(h, { path: "old/spec", requestedStatus: "deprecated" });
  await h.engine.constraints.flagDeadEnd({
    projectId: h.projectId,
    branch: "main",
    failedApproach: "Cache whole response bodies in process",
    failureReason: "the process runs out of memory at 2,000 concurrent requests",
    evidenceKind: "test_failure",
    evidence: { command: "pnpm test:load", exit_code: 1 },
    severity: "blocking",
    sourceSurface: "cli",
  });

  earlyCheckpointId = (await checkpoint(h, "main", "capsule early")).checkpoint.checkpointId;
  await commitNode(h, { path: "after/checkpoint", content: "Landed after the capsule." });
  headCheckpointId = (await checkpoint(h, "main", "capsule head")).checkpoint.checkpointId;

  await h.engine.projects.fork(h.projectId, "side", { fromBranch: "main" });
  await commitNode(h, { path: "side/node", branch: "side", content: "side work" });
  sideCheckpointId = (await checkpoint(h, "side", "side checkpoint")).checkpoint.checkpointId;
});

afterAll(() => {
  h?.close();
});

describe("capsule integration", () => {
  it("exports the named checkpoint snapshot, not live heads", async () => {
    const result = await exportCapsule({ checkpointId: earlyCheckpointId });
    const paths = result.capsule.nodes.map((node) => node.path);
    expect(paths).toContain("api/spec");
    expect(paths).not.toContain("after/checkpoint");
    expect(result.capsule.head_checkpoint_id).toBe(earlyCheckpointId);
  });

  it("keeps the capsule inside the 500-token hard cap", async () => {
    const result = await exportCapsule({ checkpointId: earlyCheckpointId });
    expect(result.tokens).toBeLessThanOrEqual(500);
    expect(result.capsule.budgets.hard).toBe(500);
  });

  it("renders the same bytes twice for the same checkpoint", async () => {
    const first = await exportCapsule({ checkpointId: earlyCheckpointId });
    const second = await exportCapsule({ checkpointId: earlyCheckpointId });
    expect(first.text).toBe(second.text);
    expect(first.capsule.render_hash).toBe(second.capsule.render_hash);
  });

  it("verifies a capsule against its render hash", async () => {
    const result = await exportCapsule({ checkpointId: earlyCheckpointId });
    const verification = verifyCapsuleText(result.text, result.capsule.render_hash);
    expect(verification.ok).toBe(true);
    expect(verification.computed).toBe(result.capsule.render_hash);
  });

  it("rejects a tampered capsule text", async () => {
    const result = await exportCapsule({ checkpointId: earlyCheckpointId });
    const tampered = result.text.replace("100 requests per second", "999 requests per second");
    expect(tampered).not.toBe(result.text);
    const verification = verifyCapsuleText(tampered, result.capsule.render_hash);
    expect(verification.ok).toBe(false);
    expect(verification.reason).toContain("does not match");
  });

  it("rejects a capsule carrying a volatile timestamp", async () => {
    const result = await exportCapsule({ checkpointId: earlyCheckpointId });
    const dirty = result.text.replace("objective: ", "objective: generated at 2026-01-01T00:00 ");
    const verification = verifyCapsuleText(dirty, result.capsule.render_hash);
    expect(verification.ok).toBe(false);
    expect(verification.reason).toContain("volatile");
  });

  it("parses the header and the verified section", async () => {
    const result = await exportCapsule({ checkpointId: earlyCheckpointId });
    const parsed = parseCapsule(result.text);
    expect(parsed.projectId).toBe(h.projectId);
    expect(parsed.branch).toBe("main");
    expect(parsed.head).toBe(earlyCheckpointId);
    expect(parsed.verified.some((line) => line.startsWith("api/spec@v1"))).toBe(true);
    expect(parsed.hypotheses.some((line) => line.startsWith("tasks/next@v1"))).toBe(true);
  });

  it("includes an active constraint with its severity", async () => {
    const result = await exportCapsule({ checkpointId: earlyCheckpointId });
    expect(result.text).toContain("DO NOT RETRY");
    expect(result.text).toContain("Cache whole response bodies in process");
    expect(result.text).toContain("blocking");
  });

  it("contains no volatile field in model-visible text", async () => {
    const result = await exportCapsule({ checkpointId: earlyCheckpointId });
    expect(findVolatileFields(result.text)).toEqual([]);
  });

  it("rejects a checkpoint that belongs to another branch", async () => {
    await expect(
      exportCapsule({ checkpointId: sideCheckpointId, branch: "main" }),
    ).rejects.toMatchObject({ code: "CHECKPOINT_NOT_FOUND" });
  });

  it("exports the branch head when no checkpoint is named", async () => {
    const result = await exportCapsule();
    expect(result.capsule.head_checkpoint_id).toBe(headCheckpointId);
    expect(result.capsule.nodes.map((node) => node.path)).toContain("after/checkpoint");
  });

  it("carries stale freshness into the capsule", async () => {
    const freshness: FreshnessContext = {
      currentTree: tree({ "api/spec": "changed", "tasks/next": "same" }),
      evidenceTrees: new Map([
        ["tree:capsule", tree({ "api/spec": "original", "tasks/next": "same" })],
      ]),
    };
    const result = await exportCapsule({ checkpointId: earlyCheckpointId, freshness });
    const node = result.capsule.nodes.find((entry) => entry.path === "api/spec");
    expect(node?.freshness).toBe("stale");
    expect(result.text).toContain("[stale:");
  });

  it("drops deprecated nodes from the rendered trust surface", async () => {
    const result = await exportCapsule({ checkpointId: earlyCheckpointId });
    expect(result.text).not.toContain("old/spec");
    expect(result.capsule.dropped.deprecated).toBe(1);
  });
});
