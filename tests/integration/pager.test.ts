import { BootService, createEdge, type EdgeRel, PageInService } from "@chronos-ctx/core-engine";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkpoint, commitNode, createHarness, type Harness } from "./helpers.js";

let h: Harness;
let headCheckpointId: string;
let pinnedVersionId: string;

function boot(extra: Record<string, unknown> = {}) {
  return new BootService({ db: h.engine.db }).boot({
    projectId: h.projectId,
    ...extra,
  });
}

function pageIn(extra: Record<string, unknown> = {}) {
  return new PageInService({ db: h.engine.db }).pageIn({
    projectId: h.projectId,
    ...extra,
  } as never);
}

beforeAll(async () => {
  h = await createHarness();

  for (let index = 0; index < 40; index += 1) {
    await commitNode(h, {
      path: `bulk/node-${String(index).padStart(2, "0")}`,
      summary: `Bulk node ${index}`,
      content: `Bulk node ${index} body.`,
    });
  }

  await commitNode(h, {
    path: "api/rate-limit",
    title: "Rate-limit policy",
    summary: "100 requests per second per account.",
    content: "The account limit protects the backend; the IP limit protects login.",
  });
  await commitNode(h, {
    path: "api/auth",
    summary: "Bearer tokens are scoped.",
    content: "Access tokens are short lived and scoped.",
  });
  await commitNode(h, {
    path: "db/schema",
    summary: "Accounts, sessions and audit rows.",
    content: "Audit rows are append-only.",
  });
  await commitNode(h, { path: "old/deprecated", requestedStatus: "deprecated" });

  await commitNode(h, {
    path: "rename/old",
    content: "Renamed content.",
  });
  await commitNode(h, {
    path: "rename/new",
    fromPath: "rename/old",
    content: "Renamed content.",
  });

  const pinned = await commitNode(h, { path: "pin/node", content: "first version" });
  pinnedVersionId = pinned.versionId;
  await commitNode(h, { path: "pin/node", content: "second version" });

  await createEdge(h.engine.db, {
    id: h.engine.ids.id("edg"),
    projectId: h.projectId,
    fromPath: "api/rate-limit",
    toPath: "db/schema",
    rel: "depends_on",
    now: h.clock.now(),
  });
  await createEdge(h.engine.db, {
    id: h.engine.ids.id("edg"),
    projectId: h.projectId,
    fromPath: "api/rate-limit",
    toPath: "api/auth",
    rel: "related_to",
    now: h.clock.now(),
  });

  await h.engine.constraints.flagDeadEnd({
    projectId: h.projectId,
    branch: "main",
    nodePath: "api/rate-limit",
    failedApproach: "Raise the limit to hide tail latency",
    failureReason: "the tail came from Redis contention, not the limit",
    evidenceKind: "test_failure",
    evidence: { command: "pnpm test:load", exit_code: 1 },
    severity: "blocking",
    sourceSurface: "cli",
  });
  await h.engine.constraints.flagDeadEnd({
    projectId: h.projectId,
    branch: "main",
    failedApproach: "Store counters in the application process",
    failureReason: "two instances disagree about the current window",
    sourceSurface: "cli",
  });

  headCheckpointId = (await checkpoint(h, "main", "pager baseline", true)).checkpoint.checkpointId;
});

afterAll(() => {
  h?.close();
});

describe("pager integration", () => {
  it("boots with counts, the objective and the branch head", async () => {
    const result = await boot();
    expect(result.counts.nodes).toBeGreaterThanOrEqual(45);
    expect(result.checkpointId).toBe(headCheckpointId);
    expect(result.text).toContain("objective: Ship a rate limiter");
    expect(result.text).toContain("CHRONOS BOOT v1");
  });

  it("keeps a default boot inside the 200-token hard cap", async () => {
    const result = await boot();
    expect(result.fits).toBe(true);
    expect(result.tokens.total).toBeLessThanOrEqual(200);
    expect(result.truncated).toBe(false);
  });

  it("truncates deterministically under a tight cap", async () => {
    const first = await boot({ maxTokens: 120, includeSummaries: true });
    const second = await boot({ maxTokens: 120, includeSummaries: true });
    expect(first.text).toBe(second.text);
    expect(first.truncated).toBe(true);
    expect(first.tokens.total).toBeLessThanOrEqual(120);
  });

  it("includes summaries only when asked", async () => {
    const local = await createHarness();
    try {
      await commitNode(local, {
        path: "api/rate-limit",
        summary: "100 requests per second per account.",
      });
      await commitNode(local, { path: "api/auth", summary: "Bearer tokens are scoped." });
      const without = await new BootService({ db: local.engine.db }).boot({
        projectId: local.projectId,
      });
      expect(without.text).not.toContain("100 requests per second per account.");
      const withSummaries = await new BootService({ db: local.engine.db }).boot({
        projectId: local.projectId,
        includeSummaries: true,
      });
      expect(withSummaries.text).toContain("api/rate-limit@v1 [unverified]");
      expect(withSummaries.text).toContain("100 requests per second per account.");
    } finally {
      local.close();
    }
  });

  it("counts deprecated nodes but keeps them out of the grouped index", async () => {
    const result = await boot();
    expect(result.counts.deprecated).toBe(1);
    expect(result.groups.map((group) => group.prefix)).not.toContain("old");
  });

  it("reports active and blocking constraints", async () => {
    const result = await boot();
    expect(result.constraints.active).toBe(2);
    expect(result.constraints.blocking).toBe(1);
    expect(result.text).toContain("constraints: 2 active (1 blocking)");
  });

  it("pages in a node with its content and status marker", async () => {
    const result = await pageIn({ paths: ["api/rate-limit"] });
    expect(result.nodes).toHaveLength(1);
    expect(result.nodes[0]?.content).toContain("The account limit protects the backend");
    expect(result.nodes[0]?.status).toBe("unverified");
    expect(result.text).toContain("<<<UNVERIFIED api/rate-limit@v1");
  });

  it("suggests a parent path for a missing descendant", async () => {
    const result = await pageIn({ paths: ["api/rate-limit/extra"] });
    expect(result.nodes).toHaveLength(0);
    expect(result.missing[0]?.path).toBe("api/rate-limit/extra");
    expect(result.missing[0]?.suggestions).toContain("api/rate-limit");
    expect(result.text).toContain("missing:");
  });

  it("deduplicates repeated requested paths", async () => {
    const result = await pageIn({ paths: ["api/auth", "api/auth", "api/auth"] });
    expect(result.nodes).toHaveLength(1);
  });

  it("rejects more than twelve paths", async () => {
    const paths = Array.from({ length: 13 }, (_, index) => `bulk/node-${index}`);
    await expect(pageIn({ paths })).rejects.toMatchObject({ code: "BUDGET_EXCEEDED" });
  });

  it("drops tail nodes to stay within a tight budget", async () => {
    const result = await pageIn({
      paths: ["api/rate-limit", "api/auth", "db/schema"],
      maxTokens: 200,
    });
    expect(result.nodes.length).toBeLessThan(3);
    expect(result.truncated).toBe(true);
    expect(result.total_tokens).toBeLessThanOrEqual(200);
  });

  it("truncates an oversized request deterministically", async () => {
    await commitNode(h, {
      path: "bulk/huge",
      content: "sentence about limits. ".repeat(800),
    });
    const first = await pageIn({ paths: ["bulk/huge"], maxTokens: 200 });
    const second = await pageIn({ paths: ["bulk/huge"], maxTokens: 200 });
    expect(first.text).toBe(second.text);
    expect(first.truncated).toBe(true);
    expect(first.total_tokens).toBeLessThanOrEqual(200);
    expect(first.warnings.some((warning) => warning.code === "TRUNCATED")).toBe(true);
  });

  it("renders path-scoped negative constraints", async () => {
    const result = await pageIn({ paths: ["api/rate-limit"] });
    expect(result.nodes[0]?.negative_constraints.length).toBeGreaterThanOrEqual(2);
    expect(result.text).toContain("DO NOT: Raise the limit to hide tail latency");
    expect(result.text).toContain("(blocking)");
  });

  it("expands one-hop neighbours by relation", async () => {
    const result = await pageIn({
      paths: ["api/rate-limit"],
      expand: ["depends_on"] as EdgeRel[],
    });
    expect(result.nodes[0]?.edges).toHaveLength(1);
    expect(result.nodes[0]?.edges[0]).toMatchObject({
      rel: "depends_on",
      to_path: "db/schema",
      summary: "Accounts, sessions and audit rows.",
    });
  });

  it("resolves an alias and reports the redirect", async () => {
    const result = await pageIn({ paths: ["rename/old"] });
    expect(result.nodes[0]?.path).toBe("rename/new");
    expect(result.nodes[0]?.resolved_from).toBe("rename/old");
    expect(result.warnings.some((warning) => warning.code === "ALIAS_REDIRECT")).toBe(true);
  });

  it("pins an older version when asked", async () => {
    const result = await pageIn({
      paths: ["pin/node"],
      versionPolicy: "pinned",
      pinnedVersions: { "pin/node": pinnedVersionId },
    });
    expect(result.nodes[0]?.version).toBe(1);
    expect(result.nodes[0]?.content).toBe("first version");
  });

  it("suggests evict candidates that are neither current nor referenced", async () => {
    const result = await pageIn({
      paths: ["api/auth"],
      suggestEvict: true,
      previouslyPaged: ["bulk/node-01"],
    });
    expect(result.evict_candidates).toEqual(["bulk/node-01"]);
  });

  it("renders JSON nodes when asked", async () => {
    const result = await pageIn({ paths: ["api/rate-limit"], format: "json" });
    expect(result.nodes[0]?.path).toBe("api/rate-limit");
    expect(result.text).toContain('"path":"api/rate-limit"');
    expect(result.text).toContain('"status":"unverified"');
  });
});
