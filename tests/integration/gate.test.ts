import { BootService, PageInService } from "@chronos-ctx/core-engine";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addEvidence, commitNode, createHarness, type Harness } from "./helpers.js";

let h: Harness;

beforeAll(async () => {
  h = await createHarness();
});

afterAll(() => {
  h?.close();
});

describe("epistemic gate integration", () => {
  it("requires evidence for a verified commit", async () => {
    await expect(
      commitNode(h, { path: "gate/no-evidence", requestedStatus: "verified" }),
    ).rejects.toMatchObject({ code: "EVIDENCE_REQUIRED" });
  });

  it("promotes with a test_pass event bound to a tree", async () => {
    const event = await addEvidence(h, {
      kind: "test_pass",
      treeHash: "tree:gate-promoted",
      coveredPaths: ["gate/promoted"],
    });
    const result = await commitNode(h, {
      path: "gate/promoted",
      requestedStatus: "verified",
      verificationEventId: event.id,
    });
    expect(result.status).toBe("verified");
    expect(result.verificationEventId).toBe(event.id);
    expect(result.node.verifiedTreeHash).toBe("tree:gate-promoted");
  });

  it("refuses a verification kind that cannot promote", async () => {
    const event = await addEvidence(h, { kind: "import_trust" });
    await expect(
      commitNode(h, {
        path: "gate/import-trust",
        requestedStatus: "verified",
        verificationEventId: event.id,
      }),
    ).rejects.toMatchObject({ code: "EVIDENCE_REQUIRED" });
  });

  it("refuses evidence with a non-zero exit code", async () => {
    const event = await addEvidence(h, { kind: "test_pass", exitCode: 1 });
    await expect(
      commitNode(h, {
        path: "gate/failing-tests",
        requestedStatus: "verified",
        verificationEventId: event.id,
      }),
    ).rejects.toMatchObject({ code: "EVIDENCE_REQUIRED" });
  });

  it("refuses a web surface even with valid evidence", async () => {
    const event = await addEvidence(h, { kind: "user_approval" });
    await expect(
      commitNode(h, {
        path: "gate/web-promotion",
        requestedStatus: "verified",
        verificationEventId: event.id,
        sourceSurface: "claude-web",
      }),
    ).rejects.toMatchObject({ code: "EVIDENCE_REQUIRED" });
  });

  it("demotes a verified node when its content changes", async () => {
    const event = await addEvidence(h, { coveredPaths: ["gate/demote"] });
    await commitNode(h, {
      path: "gate/demote",
      content: "first content",
      requestedStatus: "verified",
      verificationEventId: event.id,
    });
    const changed = await commitNode(h, {
      path: "gate/demote",
      content: "second content",
    });
    expect(changed.status).toBe("unverified");
    expect(changed.demoted).toBe(true);
    expect(changed.verificationEventId).toBeNull();
  });

  it("inherits verified on a byte-identical re-commit", async () => {
    const event = await addEvidence(h, { coveredPaths: ["gate/inherit"] });
    const first = await commitNode(h, {
      path: "gate/inherit",
      content: "unchanged content",
      requestedStatus: "verified",
      verificationEventId: event.id,
    });
    const second = await commitNode(h, {
      path: "gate/inherit",
      content: "unchanged content",
    });
    expect(second.status).toBe("verified");
    expect(second.demoted).toBe(false);
    expect(second.verificationEventId).toBe(first.verificationEventId);
  });

  it("demotes on a summary-only edit", async () => {
    const event = await addEvidence(h, { coveredPaths: ["gate/summary"] });
    await commitNode(h, {
      path: "gate/summary",
      summary: "First summary",
      content: "same body",
      requestedStatus: "verified",
      verificationEventId: event.id,
    });
    const changed = await commitNode(h, {
      path: "gate/summary",
      summary: "Second summary",
      content: "same body",
    });
    expect(changed.demoted).toBe(true);
    expect(changed.status).toBe("unverified");
  });

  it("rejects evidence older than the previous version", async () => {
    await commitNode(h, { path: "gate/stale-evidence", content: "version one" });
    const event = await addEvidence(h, { now: h.clock.t - 1000 });
    await expect(
      commitNode(h, {
        path: "gate/stale-evidence",
        content: "version two",
        requestedStatus: "verified",
        verificationEventId: event.id,
      }),
    ).rejects.toMatchObject({ code: "EVIDENCE_STALE" });
  });

  it("allows the explicit override for stale evidence", async () => {
    await commitNode(h, { path: "gate/override", content: "version one" });
    const event = await addEvidence(h, { now: h.clock.t - 1000 });
    const result = await commitNode(h, {
      path: "gate/override",
      content: "version two",
      requestedStatus: "verified",
      verificationEventId: event.id,
      allowAgentOverride: true,
    });
    expect(result.status).toBe("verified");
  });

  it("records deprecated without evidence", async () => {
    const result = await commitNode(h, {
      path: "gate/deprecated",
      requestedStatus: "deprecated",
    });
    expect(result.status).toBe("deprecated");
    expect(result.verificationEventId).toBeNull();
  });

  it("keeps deprecated nodes out of boot but retrievable with a warning", async () => {
    const boot = await new BootService({ db: h.engine.db }).boot({ projectId: h.projectId });
    expect(boot.counts.deprecated).toBeGreaterThanOrEqual(1);
    expect(boot.paths).not.toContain("gate/deprecated");

    const page = await new PageInService({ db: h.engine.db }).pageIn({
      projectId: h.projectId,
      paths: ["gate/deprecated"],
    });
    expect(page.nodes[0]?.status).toBe("deprecated");
    expect(page.text).toContain("<<<DEPRECATED");
    expect(page.warnings.some((warning) => warning.code === "DEPRECATED")).toBe(true);
  });

  it("refuses evidence from another project", async () => {
    const other = await h.engine.projects.create({ slug: "other-project", name: "Other" });
    const event = await addEvidence(h, { projectId: other.project.id });
    await expect(
      commitNode(h, {
        path: "gate/foreign-evidence",
        requestedStatus: "verified",
        verificationEventId: event.id,
      }),
    ).rejects.toMatchObject({ code: "EVIDENCE_REQUIRED" });
  });

  it("refuses an unknown verification event id", async () => {
    await expect(
      commitNode(h, {
        path: "gate/missing-evidence",
        requestedStatus: "verified",
        verificationEventId: "vev_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      }),
    ).rejects.toMatchObject({ code: "EVIDENCE_REQUIRED" });
  });
});
