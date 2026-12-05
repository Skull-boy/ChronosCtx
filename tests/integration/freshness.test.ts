import type { FreshnessContext } from "@chronos-ctx/core-engine";
import {
  CapsuleService,
  computeFreshness,
  PageInService,
  type TreeState,
} from "@chronos-ctx/core-engine";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addEvidence, checkpoint, commitNode, createHarness, type Harness } from "./helpers.js";

let h: Harness;
let capsuleCheckpointId: string;

function tree(entries: Record<string, string>): TreeState {
  return new Map(Object.entries(entries));
}

function context(current: TreeState | null, evidence: TreeState | null): FreshnessContext {
  return {
    currentTree: current,
    evidenceTrees: new Map(evidence === null ? [] : [["tree:fresh", evidence]]),
  };
}

const EVIDENCE = tree({ "api/spec": "a", "docs/readme": "b" });

beforeAll(async () => {
  h = await createHarness();
  const event = await addEvidence(h, {
    treeHash: "tree:fresh",
    coveredPaths: ["api"],
  });
  await commitNode(h, {
    path: "api/spec",
    content: "The limiter runs before the handler.",
    requestedStatus: "verified",
    verificationEventId: event.id,
  });
  await commitNode(h, { path: "docs/readme", content: "Read me." });
  await commitNode(h, { path: "old/spec", requestedStatus: "deprecated" });
  capsuleCheckpointId = (await checkpoint(h, "main", "freshness baseline")).checkpoint.checkpointId;
});

afterAll(() => {
  h?.close();
});

function pageIn(paths: string[], freshness: FreshnessContext | null) {
  return new PageInService({ db: h.engine.db }).pageIn({
    projectId: h.projectId,
    paths,
    freshness,
  });
}

describe("tree-bound freshness integration", () => {
  it("reports unknown when no workspace is attached", async () => {
    const page = await pageIn(["api/spec"], null);
    expect(page.nodes[0]?.freshness).toBe("unknown");
    expect(page.nodes[0]?.freshness_reason).toContain("no workspace attached");
  });

  it("reports unknown when the evidence tree is unavailable", async () => {
    const page = await pageIn(["api/spec"], context(EVIDENCE, null));
    expect(page.nodes[0]?.freshness).toBe("unknown");
    expect(page.nodes[0]?.freshness_reason).toContain("tree snapshot unavailable");
  });

  it("reports fresh when no covered path changed", async () => {
    const page = await pageIn(["api/spec"], context(EVIDENCE, EVIDENCE));
    expect(page.nodes[0]?.freshness).toBe("fresh");
  });

  it("reports stale when a covered path changed", async () => {
    const current = tree({ "api/spec": "changed", "docs/readme": "b" });
    const page = await pageIn(["api/spec"], context(current, EVIDENCE));
    expect(page.nodes[0]?.freshness).toBe("stale");
    expect(page.nodes[0]?.freshness_reason).toContain("1 covered path");
  });

  it("reports fresh when only an uncovered path changed", async () => {
    const current = tree({ "api/spec": "a", "docs/readme": "changed" });
    const page = await pageIn(["api/spec"], context(current, EVIDENCE));
    expect(page.nodes[0]?.freshness).toBe("fresh");
  });

  it("treats a covered directory as covering descendants", async () => {
    const current = tree({ "api/spec": "a", "docs/readme": "b", "api/extra": "new" });
    const page = await pageIn(["api/spec"], context(current, EVIDENCE));
    expect(page.nodes[0]?.freshness).toBe("stale");
    expect(page.nodes[0]?.freshness_reason).toContain("1 covered path");
  });

  it("reports stale when a covered path is removed", async () => {
    const current = tree({ "docs/readme": "b" });
    const page = await pageIn(["api/spec"], context(current, EVIDENCE));
    expect(page.nodes[0]?.freshness).toBe("stale");
  });

  it("renders the freshness marker into the page text", async () => {
    const current = tree({ "api/spec": "changed", "docs/readme": "b" });
    const page = await pageIn(["api/spec"], context(current, EVIDENCE));
    expect(page.text).toContain("[stale:");
    expect(page.warnings.some((warning) => warning.code === "STALE_EVIDENCE")).toBe(true);
  });

  it("reports unknown for an unverified node regardless of the tree", async () => {
    const page = await pageIn(["docs/readme"], context(EVIDENCE, EVIDENCE));
    expect(page.nodes[0]?.freshness).toBe("unknown");
    expect(page.nodes[0]?.freshness_reason).toContain("node is not verified");
  });

  it("reports unknown for a deprecated node", async () => {
    const page = await pageIn(["old/spec"], context(EVIDENCE, EVIDENCE));
    expect(page.nodes[0]?.freshness).toBe("unknown");
    expect(page.nodes[0]?.freshness_reason).toContain("node is deprecated");
  });

  it("makes the capsule and the pager agree about the same node", async () => {
    const current = tree({ "api/spec": "changed", "docs/readme": "b" });
    const freshness = context(current, EVIDENCE);
    const page = await pageIn(["api/spec"], freshness);
    const capsule = await new CapsuleService({ db: h.engine.db }).export({
      projectId: h.projectId,
      checkpointId: capsuleCheckpointId,
      freshness,
    });
    const node = capsule.capsule.nodes.find((entry) => entry.path === "api/spec");
    expect(page.nodes[0]?.freshness).toBe("stale");
    expect(node?.freshness).toBe("stale");
  });

  it("returns unknown when no covered paths were recorded", () => {
    const result = computeFreshness({
      evidenceTree: EVIDENCE,
      currentTree: EVIDENCE,
      coveredPaths: [],
    });
    expect(result.value).toBe("unknown");
    expect(result.reason).toContain("no covered paths");
  });
});
