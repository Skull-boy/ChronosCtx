import {
  createEdge,
  getHead,
  getVerificationEvent,
  insertVerificationEvent,
  PageInService,
} from "@chronos-ctx/core-engine";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addEvidence, commitNode, createHarness, type Harness, scalar } from "./helpers.js";

let h: Harness;

beforeAll(async () => {
  h = await createHarness();
});

afterAll(() => {
  h?.close();
});

describe("storage integration", () => {
  it("opens at the latest schema version with no pending migrations", async () => {
    const status = await h.engine.status();
    expect(status.schema.pending).toBe(false);
    expect(status.schema.current).toBe(status.schema.latest);
    expect(status.schema.current).toBeGreaterThan(0);
  });

  it("applies WAL, foreign keys and a busy timeout to every connection", async () => {
    const health = await h.engine.db.health();
    expect(health.journalMode).toBe("wal");
    expect(health.foreignKeys).toBe(true);
    expect(health.busyTimeoutMs).toBe(5000);
  });

  it("creates a project and its default branch atomically", async () => {
    const projects = await h.engine.projects.list();
    expect(projects).toHaveLength(1);
    const branches = await h.engine.projects.branches(h.projectId);
    expect(branches).toHaveLength(1);
    expect(branches[0]?.name).toBe("main");
    expect(branches[0]?.headCheckpointId).toBeNull();
  });

  it("rejects a duplicate project slug", async () => {
    await expect(
      h.engine.projects.create({ slug: h.slug, name: "Duplicate" }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("rejects a slug containing a path separator", async () => {
    await expect(h.engine.projects.create({ slug: "bad/slug", name: "Bad" })).rejects.toMatchObject(
      { code: "PATH_INVALID" },
    );
  });

  it("creates a project on a custom default branch", async () => {
    const created = await h.engine.projects.create({
      slug: "trunk-project",
      name: "Trunk",
      defaultBranch: "trunk",
    });
    const branches = await h.engine.projects.branches(created.project.id);
    expect(branches.map((branch) => branch.name)).toEqual(["trunk"]);
  });

  it("writes version 1 and the state head on the first commit", async () => {
    const result = await commitNode(h, { path: "storage/first" });
    expect(result.version).toBe(1);
    expect(result.previousVersion).toBeNull();
    const head = await getHead(h.engine.db, h.projectId, "main", "storage/first");
    expect(head?.version).toBe(1);
    expect(head?.headVersionId).toBe(result.versionId);
  });

  it("allocates project-global versions across branches", async () => {
    await commitNode(h, { path: "storage/shared", content: "main copy" });
    await h.engine.projects.fork(h.projectId, "storage-branch", { fromBranch: "main" });
    const forked = await commitNode(h, {
      path: "storage/shared",
      content: "branch copy",
      branch: "storage-branch",
    });
    expect(forked.version).toBe(2);
    const mainHead = await getHead(h.engine.db, h.projectId, "main", "storage/shared");
    expect(mainHead?.version).toBe(1);
  });

  it("rejects a stale expected_version with the current state", async () => {
    const first = await commitNode(h, { path: "storage/optimistic" });
    await expect(
      commitNode(h, { path: "storage/optimistic", expectedVersion: 0 }),
    ).rejects.toMatchObject({
      code: "VERSION_CONFLICT",
      details: { current_version: 1, current_version_id: first.versionId },
    });
    const next = await commitNode(h, {
      path: "storage/optimistic",
      content: "second",
      expectedVersion: 1,
    });
    expect(next.version).toBe(2);
  });

  it("bumps the version for a title-only edit", async () => {
    await commitNode(h, { path: "storage/title", title: "First title" });
    const edited = await commitNode(h, {
      path: "storage/title",
      title: "Second title",
    });
    expect(edited.version).toBe(2);
    expect(edited.previousVersion).toBe(1);
  });

  it("renames a path and resolves the old path through an alias", async () => {
    await commitNode(h, { path: "storage/old-name", content: "rename me" });
    const renamed = await commitNode(h, {
      path: "storage/new-name",
      fromPath: "storage/old-name",
      content: "rename me",
    });
    expect(renamed.renamedFrom).toBe("storage/old-name");

    const pager = new PageInService({ db: h.engine.db });
    const page = await pager.pageIn({
      projectId: h.projectId,
      paths: ["storage/old-name"],
    });
    expect(page.nodes).toHaveLength(1);
    expect(page.nodes[0]?.path).toBe("storage/new-name");
    expect(page.nodes[0]?.resolved_from).toBe("storage/old-name");
    expect(page.warnings.some((warning) => warning.code === "ALIAS_REDIRECT")).toBe(true);
  });

  it("rejects a write to a renamed path", async () => {
    await expect(
      commitNode(h, { path: "storage/old-name", content: "resurrect" }),
    ).rejects.toMatchObject({ code: "ALIAS_REDIRECT" });
  });

  it("dedupes a repeated constraint on the same branch", async () => {
    const input = {
      projectId: h.projectId,
      branch: "main",
      failedApproach: "Cache the entire response body in process",
      failureReason: "the process runs out of memory under load",
      sourceSurface: "cli" as const,
    };
    const first = await h.engine.constraints.flagDeadEnd(input);
    const second = await h.engine.constraints.flagDeadEnd(input);
    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(second.occurrences).toBe(2);
  });

  it("keeps the same constraint separate on another branch", async () => {
    await h.engine.projects.fork(h.projectId, "constraint-branch", { fromBranch: "main" });
    await h.engine.constraints.flagDeadEnd({
      projectId: h.projectId,
      branch: "constraint-branch",
      failedApproach: "Cache the entire response body in process",
      failureReason: "the process runs out of memory under load",
      sourceSurface: "cli",
    });
    const rows = await h.engine.constraints.list(h.projectId);
    const matching = rows.filter((row) =>
      row.failedApproach.startsWith("Cache the entire response body"),
    );
    expect(matching).toHaveLength(2);
    expect(new Set(matching.map((row) => row.branch))).toEqual(
      new Set(["main", "constraint-branch"]),
    );
  });

  it("rejects a self-edge", async () => {
    await expect(
      createEdge(h.engine.db, {
        id: h.engine.ids.id("edg"),
        projectId: h.projectId,
        fromPath: "storage/first",
        toPath: "storage/first",
        rel: "depends_on",
        now: h.clock.now(),
      }),
    ).rejects.toMatchObject({ code: "NODE_INVALID" });
  });

  it("rejects an unknown edge relation", async () => {
    await expect(
      createEdge(h.engine.db, {
        id: h.engine.ids.id("edg"),
        projectId: h.projectId,
        fromPath: "storage/first",
        toPath: "storage/title",
        rel: "likes" as never,
        now: h.clock.now(),
      }),
    ).rejects.toMatchObject({ code: "NODE_INVALID" });
  });

  it("dedupes an identical edge", async () => {
    const edge = {
      projectId: h.projectId,
      fromPath: "storage/first",
      toPath: "storage/title",
      rel: "depends_on" as const,
      now: h.clock.now(),
    };
    await createEdge(h.engine.db, { ...edge, id: h.engine.ids.id("edg") });
    await createEdge(h.engine.db, { ...edge, id: h.engine.ids.id("edg") });
    const count = await scalar(
      h,
      `SELECT COUNT(*) AS n FROM node_edges
        WHERE project_id = ? AND from_path = ? AND to_path = ? AND rel = ?`,
      [h.projectId, "storage/first", "storage/title", "depends_on"],
    );
    expect(count).toBe(1);
  });

  it("caps a verification log excerpt at 2 KB", async () => {
    await expect(
      insertVerificationEvent(h.engine.db, {
        id: h.engine.ids.id("vev"),
        projectId: h.projectId,
        kind: "test_pass",
        logExcerpt: "x".repeat(2049),
        now: h.clock.now(),
      }),
    ).rejects.toMatchObject({ code: "NODE_INVALID" });
  });

  it("stores verification coverage and tree binding without loss", async () => {
    const event = await addEvidence(h, {
      kind: "typecheck_pass",
      coveredPaths: ["api", "db/schema"],
      treeHash: "tree:roundtrip",
      command: "pnpm typecheck",
    });
    const stored = await getVerificationEvent(h.engine.db, event.id);
    expect(stored).toMatchObject({
      kind: "typecheck_pass",
      treeHash: "tree:roundtrip",
      coveredPaths: ["api", "db/schema"],
      exitCode: 0,
      command: "pnpm typecheck",
    });
  });
});
