import { countCheckpoints, getBranchHead, listCheckpoints } from "@chronos-ctx/core-engine";
import { describe, expect, it } from "vitest";
import { checkpoint, commitNode, createHarness, type Harness } from "./helpers.js";

async function withHarness(fn: (h: Harness) => Promise<void>): Promise<void> {
  const h = await createHarness();
  try {
    await fn(h);
  } finally {
    h.close();
  }
}

describe("snapshot and checkpoint integration", () => {
  it("captures the same state once", async () => {
    await withHarness(async (h) => {
      await commitNode(h, { path: "snap/one", content: "one" });
      const first = await h.engine.snapshots.capture(h.projectId, "main");
      const second = await h.engine.snapshots.capture(h.projectId, "main");
      expect(first.inserted).toBe(true);
      expect(second.inserted).toBe(false);
      expect(second.snapshot.id).toBe(first.snapshot.id);
      const stats = await h.engine.snapshots.stats(h.projectId);
      expect(stats.rows).toBe(1);
    });
  });

  it("shares content_root but not snapshot_hash across version-only differences", async () => {
    await withHarness(async (h) => {
      await commitNode(h, { path: "snap/identity", content: "identical body" });
      const first = await h.engine.snapshots.capture(h.projectId, "main");
      await commitNode(h, { path: "snap/identity", content: "identical body" });
      const second = await h.engine.snapshots.capture(h.projectId, "main");

      expect(first.entries[0]?.contentHash).toBe(second.entries[0]?.contentHash);
      expect(first.entries[0]?.versionId).not.toBe(second.entries[0]?.versionId);
      expect(first.snapshot.contentRoot).toBe(second.snapshot.contentRoot);
      expect(first.snapshot.snapshotHash).not.toBe(second.snapshot.snapshotHash);
      expect((await h.engine.snapshots.stats(h.projectId)).rows).toBe(2);
    });
  });

  it("links each checkpoint to its parent", async () => {
    await withHarness(async (h) => {
      await commitNode(h, { path: "snap/chain", content: "one" });
      const first = await checkpoint(h, "main", "first");
      await commitNode(h, { path: "snap/chain", content: "two" });
      const second = await checkpoint(h, "main", "second");
      expect(first.checkpoint.parentCheckpointId).toBeNull();
      expect(second.checkpoint.parentCheckpointId).toBe(first.checkpoint.checkpointId);
    });
  });

  it("moves the branch head to the newest checkpoint", async () => {
    await withHarness(async (h) => {
      await commitNode(h, { path: "snap/head", content: "one" });
      await checkpoint(h, "main", "first");
      await commitNode(h, { path: "snap/head", content: "two" });
      const second = await checkpoint(h, "main", "second");
      const head = await getBranchHead(h.engine.db, h.projectId, "main");
      expect(head?.checkpointId).toBe(second.checkpoint.checkpointId);
    });
  });

  it("reports one row and one content root for a deduped state", async () => {
    await withHarness(async (h) => {
      await commitNode(h, { path: "snap/stats", content: "one" });
      await h.engine.snapshots.capture(h.projectId, "main");
      await h.engine.snapshots.capture(h.projectId, "main");
      const stats = await h.engine.snapshots.stats(h.projectId);
      expect(stats.rows).toBe(1);
      expect(stats.distinctContentRoots).toBe(1);
      expect(stats.bytes).toBeGreaterThan(0);
    });
  });

  it("marks a repeated checkpoint as deduped", async () => {
    await withHarness(async (h) => {
      await commitNode(h, { path: "snap/dedupe", content: "one" });
      const first = await checkpoint(h, "main", "first");
      const second = await checkpoint(h, "main", "second");
      expect(first.deduped).toBe(false);
      expect(second.deduped).toBe(true);
      expect(second.snapshot.id).toBe(first.snapshot.id);
    });
  });

  it("preserves content_root across a fork while allocating new versions", async () => {
    await withHarness(async (h) => {
      await commitNode(h, { path: "snap/base", content: "base body" });
      const main = await checkpoint(h, "main", "main baseline");

      await h.engine.projects.fork(h.projectId, "fork", { fromBranch: "main" });
      await commitNode(h, {
        path: "snap/base",
        content: "base body",
        branch: "fork",
      });
      const fork = await checkpoint(h, "fork", "fork baseline");

      expect(fork.snapshot.contentRoot).toBe(main.snapshot.contentRoot);
      expect(fork.snapshot.snapshotHash).not.toBe(main.snapshot.snapshotHash);
    });
  });

  it("records the snapshot node count", async () => {
    await withHarness(async (h) => {
      await commitNode(h, { path: "snap/a", content: "a" });
      await commitNode(h, { path: "snap/b", content: "b" });
      await commitNode(h, { path: "snap/c", content: "c" });
      const result = await checkpoint(h, "main", "three nodes");
      expect(result.snapshot.nodeCount).toBe(3);
      expect(result.checkpoint.nodeCount).toBe(3);
    });
  });

  it("lists checkpoints newest first", async () => {
    await withHarness(async (h) => {
      await commitNode(h, { path: "snap/list", content: "one" });
      const first = await checkpoint(h, "main", "first");
      await commitNode(h, { path: "snap/list", content: "two" });
      const second = await checkpoint(h, "main", "second");
      const rows = await listCheckpoints(h.engine.db, h.projectId, "main");
      expect(rows.map((row) => row.checkpointId)).toEqual([
        second.checkpoint.checkpointId,
        first.checkpoint.checkpointId,
      ]);
    });
  });

  it("counts checkpoints project-wide", async () => {
    await withHarness(async (h) => {
      await commitNode(h, { path: "snap/count", content: "one" });
      await checkpoint(h, "main", "first");
      await h.engine.projects.fork(h.projectId, "count-fork", { fromBranch: "main" });
      await commitNode(h, {
        path: "snap/count",
        content: "two",
        branch: "count-fork",
      });
      await checkpoint(h, "count-fork", "second");
      expect(await countCheckpoints(h.engine.db, h.projectId)).toBe(2);
    });
  });
});
