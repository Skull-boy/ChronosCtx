import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ChronosError } from "@chronos-ctx/shared-types";
import { afterEach, describe, expect, it } from "vitest";
import { acquireIndexLease, indexLeasePath, inspectIndexFile } from "./index-file.js";
import { initShadowRepo, type ShadowRepoLocation } from "./repo.js";
import {
  loadCurrentManifest,
  loadManifest,
  MANIFEST_SHARDS,
  snapshotStorePaths,
  validateBranchName,
  WorkspaceSnapshotter,
} from "./snapshot.js";

const created: string[] = [];

function tempDir(prefix = "chronos-snapshot-"): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  created.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of created.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

function write(root: string, rel: string, content: string): void {
  const abs = join(root, ...rel.split("/"));
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content, "utf8");
}

function git(gitDir: string, args: string[]): string {
  const result = spawnSync("git", ["--git-dir", gitDir, ...args], {
    encoding: "utf8",
    windowsHide: true,
  });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

function setup(files: Record<string, string> = { "src/a.ts": "const a = 1;\n" }): {
  workspace: string;
  location: ShadowRepoLocation;
} {
  const root = tempDir();
  const workspace = join(root, "workspace");
  mkdirSync(workspace, { recursive: true });
  for (const [rel, content] of Object.entries(files)) write(workspace, rel, content);
  const result = initShadowRepo({
    home: join(root, "home"),
    workspace,
    projectId: "prj_snapshot_test",
  });
  return { workspace, location: result.location };
}

const CREATED_AT = Date.UTC(2026, 0, 2, 3, 4, 5, 0);

describe("manifest capture", () => {
  it("builds a deterministic content-addressed manifest and shards by path", () => {
    const { workspace, location } = setup({
      "src/a.ts": "alpha\n",
      "src/b.ts": "beta\n",
      "README.md": "# readme\n",
    });
    write(workspace, ".chronos/state.json", '{"hidden":true}\n');
    write(workspace, ".git/HEAD", "ref: refs/heads/main\n");
    write(workspace, ".gitignore", "node_modules/\n*.log\n");
    write(workspace, "node_modules/pkg/index.js", "ignored\n");
    write(workspace, "debug.log", "ignored\n");

    const snapshotter = new WorkspaceSnapshotter({ location });
    const first = snapshotter.capture({ mode: "reconcile" });
    expect(first.mode).toBe("reconcile");
    expect(first.drift.changed).toBe(false);
    expect(first.manifest.count).toBe(4);
    expect(first.manifest.paths()).toEqual([".gitignore", "README.md", "src/a.ts", "src/b.ts"]);
    expect(first.skipped_files).toEqual([]);
    expect(first.manifest.shards).toHaveLength(MANIFEST_SHARDS);
    expect(first.partial).toBe(false);

    const entry = first.manifest.get("src/a.ts");
    expect(entry?.mode).toBe("100644");
    expect(entry?.size).toBe(6);
    expect(entry?.hash).toMatch(/^[0-9a-f]{64}$/u);
    expect(entry?.gitOid).toMatch(/^[0-9a-f]{40}$/u);

    const paths = snapshotStorePaths(location.object_store_dir);
    expect(existsSync(paths.currentFile)).toBe(true);
    expect(loadCurrentManifest(paths)?.snapshotId).toBe(first.snapshot_id);
    expect(loadManifest(paths, first.snapshot_id).paths()).toEqual(first.manifest.paths());

    const second = new WorkspaceSnapshotter({ location }).capture({ mode: "reconcile" });
    expect(second.snapshot_id).toBe(first.snapshot_id);
    expect(second.manifest_bytes_written).toBe(0);
    expect(second.shards_written).toBe(0);
  });

  it("captures only the changed shard on the incremental path", () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 300; i += 1) files[`src/f${i}.ts`] = `export const v${i} = ${i};\n`;
    const { workspace, location } = setup(files);
    const paths = snapshotStorePaths(location.object_store_dir);
    const snapshotter = new WorkspaceSnapshotter({ location });

    const prime = snapshotter.capture({ mode: "reconcile" });
    expect(prime.manifest.count).toBe(300);
    const shardsAfterPrime = readdirSync(paths.shardsDir).length;
    expect(shardsAfterPrime).toBeGreaterThan(1);

    write(workspace, "src/f17.ts", "export const v17 = 1700;\n");
    const incremental = snapshotter.capture({
      mode: "incremental",
      changedPaths: ["src/f17.ts"],
    });
    expect(incremental.mode).toBe("incremental");
    expect(incremental.added).toEqual([]);
    expect(incremental.modified).toEqual(["src/f17.ts"]);
    expect(incremental.deleted).toEqual([]);
    expect(incremental.hashed).toBe(1);
    expect(incremental.reused).toBe(0);
    expect(incremental.shards_written).toBe(1);
    expect(incremental.manifest_bytes_written).toBeLessThan(32_000);
    expect(readdirSync(paths.shardsDir).length).toBeGreaterThanOrEqual(shardsAfterPrime);
    expect(incremental.snapshot_id).not.toBe(prime.snapshot_id);
    expect(incremental.manifest.get("src/f17.ts")?.hash).not.toBe(
      prime.manifest.get("src/f17.ts")?.hash,
    );
    expect(incremental.manifest.get("src/f17.ts")?.gitOid).not.toBe(
      prime.manifest.get("src/f17.ts")?.gitOid,
    );

    // Watcher reporting a delete removes the entry and only the touched shard.
    rmSync(join(workspace, "src", "f42.ts"));
    const deletion = snapshotter.capture({
      mode: "incremental",
      changedPaths: ["src/f42.ts"],
    });
    expect(deletion.deleted).toEqual(["src/f42.ts"]);
    expect(deletion.manifest.count).toBe(299);
    expect(deletion.manifest.get("src/f42.ts")).toBeUndefined();
    expect(deletion.shards_written).toBe(1);

    // An unchanged path reuses the stat/hash result.
    const unchanged = snapshotter.capture({
      mode: "incremental",
      changedPaths: ["src/f17.ts"],
    });
    expect(unchanged.reused).toBe(1);
    expect(unchanged.hashed).toBe(0);
    expect(unchanged.snapshot_id).toBe(deletion.snapshot_id);
    expect(unchanged.manifest_bytes_written).toBe(0);
  });

  it("falls back to reconciliation when an incremental capture has no warm manifest", () => {
    const { workspace, location } = setup();
    write(workspace, "src/extra.ts", "extra\n");
    const snapshotter = new WorkspaceSnapshotter({ location });
    const result = snapshotter.capture({ mode: "incremental", changedPaths: ["src/extra.ts"] });
    expect(result.mode).toBe("reconcile");
    expect(result.manifest.paths()).toEqual(["src/a.ts", "src/extra.ts"]);
  });

  it("reconciles drift and raises WATCHER_DRIFT with the paths", () => {
    const { workspace, location } = setup();
    const snapshotter = new WorkspaceSnapshotter({ location });
    snapshotter.capture({ mode: "reconcile" });

    // Simulate a missed watcher event.
    write(workspace, "src/a.ts", "const a = 2;\n");
    write(workspace, "src/new.ts", "const n = 1;\n");

    const quiet = snapshotter.capture({ mode: "reconcile" });
    expect(quiet.manifest.paths()).toEqual(["src/a.ts", "src/new.ts"]);
    expect(quiet.drift).toEqual({ changed: true, paths: ["src/a.ts", "src/new.ts"] });
    expect(quiet.modified).toEqual(["src/a.ts"]);
    expect(quiet.added).toEqual(["src/new.ts"]);

    write(workspace, "src/a.ts", "const a = 3;\n");
    let thrown: unknown;
    try {
      snapshotter.reconcile();
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ChronosError);
    expect((thrown as ChronosError).code).toBe("WATCHER_DRIFT");
    expect((thrown as ChronosError).details?.drifted_files).toEqual(["src/a.ts"]);
    // The manifest is rebuilt before the error is raised, so the next capture is clean.
    const after = snapshotter.capture({ mode: "reconcile" });
    expect(after.drift.changed).toBe(false);
    expect(after.manifest.get("src/a.ts")?.size).toBe(13);
  });

  it("recovers a manifest corrupted on disk by falling back to a full walk", () => {
    const { workspace, location } = setup();
    const paths = snapshotStorePaths(location.object_store_dir);
    const snapshotter = new WorkspaceSnapshotter({ location });
    const first = snapshotter.capture({ mode: "reconcile" });
    writeFileSync(join(paths.manifestsDir, `${first.snapshot_id}.json`), "{}", "utf8");
    snapshotter.refresh();
    const recovered = snapshotter.capture({ mode: "reconcile" });
    expect(recovered.mode).toBe("reconcile");
    expect(recovered.manifest.paths()).toEqual(["src/a.ts"]);
    expect(recovered.snapshot_id).toBe(first.snapshot_id);
    expect(workspace.length).toBeGreaterThan(0);
  });

  it("handles file-to-directory and directory-to-file transitions on reconciliation", () => {
    const { workspace, location } = setup({ a: "file\n", "dir/b": "bee\n" });
    const snapshotter = new WorkspaceSnapshotter({ location });
    snapshotter.capture({ mode: "reconcile" });

    rmSync(join(workspace, "a"));
    mkdirSync(join(workspace, "a"));
    write(workspace, "a/child.ts", "child\n");
    rmSync(join(workspace, "dir"), { recursive: true });
    write(workspace, "dir", "now-a-file\n");

    const next = snapshotter.capture({ mode: "reconcile" });
    expect(next.manifest.paths()).toEqual(["a/child.ts", "dir"]);
    expect(next.deleted.sort()).toEqual(["a", "dir/b"]);
    expect(next.added.sort()).toEqual(["a/child.ts", "dir"]);
  });
});

describe("caps, symlinks and submodules", () => {
  it("reports oversized files and total-byte caps with CHECKPOINT_PARTIAL", () => {
    const { workspace, location } = setup({ "keep.ts": "ok\n" });
    write(workspace, "big.ts", "0123456789");
    write(workspace, "one.ts", "11");
    write(workspace, "two.ts", "22");
    const snapshotter = new WorkspaceSnapshotter({
      location,
      caps: { maxFileBytes: 8, maxFiles: 10, maxTotalBytes: 6 },
    });
    const result = snapshotter.capture({ mode: "reconcile" });
    expect(result.partial).toBe(true);
    expect(result.warnings.some((warning) => warning.code === "CHECKPOINT_PARTIAL")).toBe(true);
    const byPath = new Map(result.skipped_files.map((entry) => [entry.path, entry]));
    expect(byPath.get("big.ts")?.reason).toBe("max_file_bytes");
    expect(byPath.get("big.ts")?.size).toBe(10);
    expect(byPath.get("two.ts")?.reason).toBe("max_total_bytes");
    // Skipped files are absent from the tree; the remaining entries fit the cap.
    expect(result.manifest.get("big.ts")).toBeUndefined();
    expect(result.manifest.get("two.ts")).toBeUndefined();
    expect(result.manifest.paths()).toEqual(["keep.ts", "one.ts"]);
    expect(result.manifest.count).toBe(2);
    expect(result.manifest.totalBytes).toBe(5);

    // The skipped list persists across incremental captures so omission is never silent.
    write(workspace, "one.ts", "xyz");
    const incremental = snapshotter.capture({ mode: "incremental", changedPaths: ["one.ts"] });
    expect(incremental.partial).toBe(true);
    expect(incremental.manifest.totalBytes).toBe(6);
    expect(incremental.skipped_files.map((entry) => entry.path)).toEqual(["big.ts", "two.ts"]);

    // Shrinking the oversized file lifts the file-size skip, but the aggregate
    // cap still keeps it out until the total shrinks as well.
    write(workspace, "big.ts", "tiny");
    const recovered = snapshotter.capture({ mode: "incremental", changedPaths: ["big.ts"] });
    expect(recovered.skipped_files.find((entry) => entry.path === "big.ts")?.reason).toBe(
      "max_total_bytes",
    );
    expect(recovered.skipped_files.some((entry) => entry.path === "two.ts")).toBe(true);
  });

  it("enforces maxFiles and admits a previously skipped file after a slot opens", () => {
    const { workspace, location } = setup({
      a: "a\n",
      b: "b\n",
      c: "c\n",
      d: "d\n",
      e: "e\n",
    });
    const snapshotter = new WorkspaceSnapshotter({
      location,
      caps: { maxFiles: 3, maxFileBytes: 100, maxTotalBytes: 1000 },
    });
    const result = snapshotter.capture({ mode: "reconcile" });
    expect(result.manifest.paths()).toEqual(["a", "b", "c"]);
    expect(result.skipped_files.map((entry) => entry.path)).toEqual(["d", "e"]);
    expect(result.skipped_files.every((entry) => entry.reason === "max_files")).toBe(true);

    rmSync(join(workspace, "a"));
    const afterDelete = snapshotter.capture({ mode: "incremental", changedPaths: ["a"] });
    expect(afterDelete.manifest.paths()).toEqual(["b", "c"]);
    expect(afterDelete.skipped_files.map((entry) => entry.path)).toEqual(["d", "e"]);

    write(workspace, "d", "updated\n");
    const admitted = snapshotter.capture({ mode: "incremental", changedPaths: ["d"] });
    expect(admitted.manifest.paths()).toEqual(["b", "c", "d"]);
    expect(admitted.skipped_files.map((entry) => entry.path)).toEqual(["e"]);
    expect(admitted.manifest.get("d")?.size).toBe(8);
  });

  it("enforces lowered caps against an existing manifest deterministically", () => {
    const files: Record<string, string> = {
      "a.ts": "a\n",
      "b.ts": "bb\n",
      "c.ts": "ccc\n",
      "d.ts": "0123456789\n",
    };
    const { location } = setup(files);
    const initial = new WorkspaceSnapshotter({ location }).capture({ mode: "reconcile" });
    expect(initial.manifest.paths()).toEqual(["a.ts", "b.ts", "c.ts", "d.ts"]);

    const narrowed = new WorkspaceSnapshotter({
      location,
      caps: { maxFiles: 2, maxTotalBytes: 100, maxFileBytes: 5 },
    });
    const result = narrowed.capture({ mode: "reconcile" });
    expect(result.manifest.paths()).toEqual(["a.ts", "b.ts"]);
    expect(result.manifest.totalBytes).toBe(5);
    expect(result.partial).toBe(true);
    const reasons = new Map(result.skipped_files.map((entry) => [entry.path, entry.reason]));
    expect(reasons.get("c.ts")).toBe("max_files");
    expect(reasons.get("d.ts")).toBe("max_file_bytes");
    expect(result.warnings.some((warning) => warning.code === "CHECKPOINT_PARTIAL")).toBe(true);

    const tiny = new WorkspaceSnapshotter({
      location,
      caps: { maxFiles: 10, maxTotalBytes: 4, maxFileBytes: 100 },
    });
    const trimmed = tiny.capture({ mode: "reconcile" });
    expect(trimmed.manifest.paths()).toEqual(["a.ts"]);
    expect(trimmed.skipped_files.find((entry) => entry.path === "b.ts")?.reason).toBe(
      "max_total_bytes",
    );
  });

  it("skips a file over maxFileBytes and re-admits it once it shrinks", () => {
    const { workspace, location } = setup({ "ok.ts": "ok\n" });
    write(workspace, "big.ts", "0123456789");
    const snapshotter = new WorkspaceSnapshotter({
      location,
      caps: { maxFileBytes: 8 },
    });
    const first = snapshotter.capture({ mode: "reconcile" });
    expect(first.manifest.paths()).toEqual(["ok.ts"]);
    expect(first.skipped_files).toEqual([{ path: "big.ts", reason: "max_file_bytes", size: 10 }]);
    expect(first.warnings[0]?.paths).toEqual(["big.ts"]);

    write(workspace, "big.ts", "tiny");
    const second = snapshotter.capture({ mode: "incremental", changedPaths: ["big.ts"] });
    expect(second.manifest.paths()).toEqual(["big.ts", "ok.ts"]);
    expect(second.skipped_files).toEqual([]);
    expect(second.partial).toBe(false);
    expect(second.warnings).toEqual([]);
  });

  it("falls back to a walk when .gitignore changes so newly ignored paths are removed", () => {
    const { workspace, location } = setup({ "keep.ts": "keep\n", "drop.log": "drop\n" });
    const snapshotter = new WorkspaceSnapshotter({ location });
    const first = snapshotter.capture({ mode: "reconcile" });
    expect(first.manifest.paths()).toEqual(["drop.log", "keep.ts"]);

    write(workspace, ".gitignore", "*.log\n");
    const second = snapshotter.capture({ mode: "incremental", changedPaths: [".gitignore"] });
    expect(second.mode).toBe("incremental");
    expect(second.manifest.paths()).toEqual([".gitignore", "keep.ts"]);
    expect(second.deleted).toEqual(["drop.log"]);
  });

  it("handles directory-to-file transitions on the incremental path", () => {
    const { workspace, location } = setup({
      "dir/a.ts": "a\n",
      "dir/sub/b.ts": "b\n",
      file: "file\n",
    });
    const snapshotter = new WorkspaceSnapshotter({ location });
    snapshotter.capture({ mode: "reconcile" });

    rmSync(join(workspace, "dir"), { recursive: true });
    write(workspace, "dir", "now-a-file\n");
    const toFile = snapshotter.capture({ mode: "incremental", changedPaths: ["dir"] });
    expect(toFile.manifest.paths()).toEqual(["dir", "file"]);
    expect(toFile.deleted.sort()).toEqual(["dir/a.ts", "dir/sub/b.ts"]);
    expect(toFile.added).toEqual(["dir"]);

    rmSync(join(workspace, "dir"));
    write(workspace, "dir/child.ts", "child\n");
    const toDir = snapshotter.capture({ mode: "incremental", changedPaths: ["dir"] });
    expect(toDir.manifest.paths()).toEqual(["dir/child.ts", "file"]);
    expect(toDir.deleted).toEqual(["dir"]);
    expect(toDir.added).toEqual(["dir/child.ts"]);
  });

  it("encodes submodules as gitlink entries without snapshotting contents", () => {
    const root = tempDir();
    const workspace = join(root, "workspace");
    const submodule = join(workspace, "vendor", "lib");
    mkdirSync(submodule, { recursive: true });
    write(workspace, "app.ts", "app\n");
    write(submodule, "inner.ts", "inner\n");
    spawnSync("git", ["init", "--quiet"], { cwd: submodule, windowsHide: true });
    spawnSync("git", ["add", "inner.ts"], { cwd: submodule, windowsHide: true });
    spawnSync(
      "git",
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@localhost",
        "commit",
        "--quiet",
        "-m",
        "init",
      ],
      { cwd: submodule, windowsHide: true },
    );
    const commit = spawnSync("git", ["rev-parse", "HEAD"], {
      cwd: submodule,
      encoding: "utf8",
      windowsHide: true,
    }).stdout.trim();

    const result = initShadowRepo({
      home: join(root, "home"),
      workspace,
      projectId: "prj_submodule",
    });
    const snapshotter = new WorkspaceSnapshotter({ location: result.location });
    const captured = snapshotter.capture({ mode: "reconcile" });
    expect(captured.submodules).toEqual([{ path: "vendor/lib", commit }]);
    expect(captured.manifest.paths()).toEqual(["app.ts", "vendor/lib"]);
    const gitlink = captured.manifest.get("vendor/lib");
    expect(gitlink?.mode).toBe("160000");
    expect(gitlink?.gitOid).toBe(commit);
    expect(captured.manifest.get("vendor/lib/inner.ts")).toBeUndefined();

    const materialized = snapshotter.materializeGit(captured.manifest, {
      branch: "main",
      message: "submodule checkpoint",
      createdAt: CREATED_AT,
      mode: "manifest",
    });
    const listing = git(result.location.git_dir, ["ls-tree", "-r", materialized.tree_hash]);
    expect(listing).toContain(`160000 commit ${commit}\tvendor/lib`);
    expect(listing).not.toContain("vendor/lib/inner.ts");
  });

  it("omits symlinks where unsupported and reports mode_drift", () => {
    const { workspace, location } = setup({ "target.txt": "target\n" });
    try {
      symlinkSync("target.txt", join(workspace, "link.txt"));
    } catch {
      return; // Windows without symlink privilege: nothing to exercise.
    }
    const snapshotter = new WorkspaceSnapshotter({ location, symlinks: false });
    const result = snapshotter.capture({ mode: "reconcile" });
    expect(result.manifest.get("link.txt")).toBeUndefined();
    expect(result.symlink_skipped).toEqual(["link.txt"]);
    expect(result.warnings.some((warning) => warning.code === "mode_drift")).toBe(true);
    expect(result.partial).toBe(false);

    const supported = new WorkspaceSnapshotter({ location, symlinks: true });
    const withLink = supported.capture({ mode: "reconcile" });
    expect(withLink.manifest.get("link.txt")?.mode).toBe("120000");
    expect(withLink.manifest.get("link.txt")?.size).toBe("target.txt".length);
    const tree = supported.materializeGit(withLink.manifest, {
      branch: "main",
      message: "symlink checkpoint",
      createdAt: CREATED_AT,
    });
    expect(git(location.git_dir, ["ls-tree", tree.tree_hash, "link.txt"])).toContain("120000 blob");
  });
});

describe("git materialisation and persistent index", () => {
  it("materialises the same tree as git add -A and updates the index incrementally", () => {
    const root = tempDir();
    const workspace = join(root, "workspace");
    mkdirSync(workspace, { recursive: true });
    write(
      workspace,
      ".gitignore",
      [
        "node_modules/",
        "*.log",
        "!important.log",
        "/root-only.txt",
        "dist/**",
        "docs/**/*.tmp",
        "cache/",
        "",
      ].join("\n"),
    );
    write(workspace, "src/a.ts", "const a = 1;\n");
    write(workspace, "src/root-only.txt", "kept because anchored pattern is root-only\n");
    write(workspace, "README.md", "# readme\n");
    write(workspace, "important.log", "kept by negation\n");
    write(workspace, "debug.log", "ignored\n");
    write(workspace, "root-only.txt", "ignored\n");
    write(workspace, "node_modules/pkg/index.js", "ignored\n");
    write(workspace, "dist/out.js", "ignored\n");
    write(workspace, "docs/a.tmp", "ignored\n");
    write(workspace, "docs/sub/b.tmp", "ignored\n");
    write(workspace, "cache/keep.txt", "ignored\n");
    write(workspace, "empty-dir/.keep", "kept\n");
    let symlinkCreated = false;
    try {
      symlinkSync("README.md", join(workspace, "link.md"));
      symlinkCreated = true;
    } catch {
      // Windows without symlink privilege: the rest of the tree still has parity.
    }

    const home = join(root, "home");
    const manifestRepo = initShadowRepo({ home, workspace, projectId: "prj_manifest_equiv" });
    const referenceRepo = initShadowRepo({ home, workspace, projectId: "prj_reference_equiv" });
    const manifestSnapshotter = new WorkspaceSnapshotter({ location: manifestRepo.location });
    const referenceSnapshotter = new WorkspaceSnapshotter({ location: referenceRepo.location });

    const manifest = manifestSnapshotter.capture({ mode: "reconcile" });
    const expectedPaths = [
      ".gitignore",
      "README.md",
      "empty-dir/.keep",
      "important.log",
      ...(symlinkCreated ? ["link.md"] : []),
      "src/a.ts",
      "src/root-only.txt",
    ];
    expect(manifest.manifest.paths()).toEqual(expectedPaths);
    const manifestTree = manifestSnapshotter.materializeGit(manifest.manifest, {
      branch: "main",
      message: "equivalence checkpoint",
      createdAt: CREATED_AT,
    });
    const referenceCapture = referenceSnapshotter.capture({ mode: "reconcile" });
    const referenceTree = referenceSnapshotter.materializeGit(referenceCapture.manifest, {
      branch: "main",
      message: "equivalence checkpoint",
      createdAt: CREATED_AT,
      mode: "full",
    });
    expect(referenceTree.tree_hash).toBe(manifestTree.tree_hash);
    expect(manifestTree.index_rebuilt).toBe(true);
    expect(manifestTree.rebuild_reason).toBe("missing");

    const listing = git(manifestRepo.location.git_dir, [
      "ls-tree",
      "-r",
      "--name-only",
      manifestTree.tree_hash,
    ]);
    expect(listing.split("\n")).toEqual(expectedPaths);

    // The same snapshot, message, timestamp and no parent gives the same commit
    // even under a different branch ref: identity, date and env are deterministic.
    const copy = manifestSnapshotter.materializeGit(manifest.manifest, {
      branch: "copy",
      message: "equivalence checkpoint",
      createdAt: CREATED_AT,
      parentCommitHash: null,
    });
    expect(copy.commit_hash).toBe(manifestTree.commit_hash);
    expect(copy.tree_hash).toBe(manifestTree.tree_hash);
    expect(copy.index_rebuilt).toBe(false);
    expect(copy.index_entries_updated).toBe(0);

    // Incremental edit: update one file, delete one and add one, then compare
    // the tree produced from the manifest against a fresh full `git add -A`.
    write(workspace, "src/a.ts", "const a = 2;\n");
    rmSync(join(workspace, "README.md"));
    write(workspace, "src/new.ts", "export const added = true;\n");
    const next = manifestSnapshotter.capture({
      mode: "incremental",
      changedPaths: ["src/a.ts", "README.md", "src/new.ts"],
    });
    expect(next.modified).toEqual(["src/a.ts"]);
    expect(next.deleted).toEqual(["README.md"]);
    expect(next.added).toEqual(["src/new.ts"]);
    const nextTree = manifestSnapshotter.materializeGit(next.manifest, {
      branch: "main",
      message: "incremental checkpoint",
      createdAt: CREATED_AT + 1000,
    });
    expect(nextTree.parent_commit_hash).toBe(manifestTree.commit_hash);
    expect(nextTree.index_rebuilt).toBe(false);
    expect(nextTree.index_entries_updated).toBe(3);
    const nextReferenceCapture = referenceSnapshotter.capture({ mode: "reconcile" });
    const nextReferenceTree = referenceSnapshotter.materializeGit(nextReferenceCapture.manifest, {
      branch: "main",
      message: "incremental checkpoint",
      createdAt: CREATED_AT + 1000,
      mode: "full",
    });
    expect(nextTree.tree_hash).toBe(nextReferenceTree.tree_hash);
    const nextListing = git(manifestRepo.location.git_dir, [
      "ls-tree",
      "-r",
      "--name-only",
      nextTree.tree_hash,
    ]);
    expect(nextListing).toContain("src/new.ts");
    expect(nextListing).not.toContain("README.md");
    expect(nextListing).toContain("src/a.ts");
  });

  it("detects a corrupt index checksum and rebuilds from the manifest", () => {
    const { workspace, location } = setup({ "src/a.ts": "const a = 1;\n" });
    const snapshotter = new WorkspaceSnapshotter({ location });
    const first = snapshotter.capture({ mode: "reconcile" });
    const materialized = snapshotter.materializeGit(first.manifest, {
      branch: "main",
      message: "first",
      createdAt: CREATED_AT,
    });
    const index = location.index_file;
    expect(inspectIndexFile(index).valid).toBe(true);

    const bytes = readFileSync(index);
    bytes[bytes.length - 1] = (bytes[bytes.length - 1] ?? 0) ^ 0xff;
    writeFileSync(index, bytes);
    writeFileSync(`${index}.lock`, "stale");
    expect(inspectIndexFile(index)).toMatchObject({
      corrupt: true,
      reason: "index checksum mismatch",
    });

    write(workspace, "src/a.ts", "const a = 2;\n");
    const next = snapshotter.capture({
      mode: "incremental",
      changedPaths: ["src/a.ts"],
    });
    const repaired = snapshotter.materializeGit(next.manifest, {
      branch: "main",
      message: "second",
      createdAt: CREATED_AT + 1000,
    });
    expect(repaired.index_rebuilt).toBe(true);
    expect(repaired.rebuild_reason).toBe("index checksum mismatch");
    expect(repaired.parent_commit_hash).toBe(materialized.commit_hash);
    expect(existsSync(`${index}.lock`)).toBe(false);
    expect(inspectIndexFile(index).valid).toBe(true);
    const expectedListing = git(location.git_dir, ["ls-tree", "-r", repaired.tree_hash]);
    expect(expectedListing).toContain("src/a.ts");

    // A missing index is also rebuilt with a clear reason.
    rmSync(index);
    const missing = snapshotter.materializeGit(next.manifest, {
      branch: "missing-index",
      message: "missing index",
      createdAt: CREATED_AT + 2000,
      parentCommitHash: null,
    });
    expect(missing.index_rebuilt).toBe(true);
    expect(missing.rebuild_reason).toBe("missing");
    expect(missing.tree_hash).toBe(repaired.tree_hash);
  });

  it("refuses materialisation while another writer holds the index lease", () => {
    const { location } = setup();
    const snapshotter = new WorkspaceSnapshotter({ location });
    const captured = snapshotter.capture({ mode: "reconcile" });
    const lease = acquireIndexLease(location.index_file);
    try {
      let thrown: unknown;
      try {
        snapshotter.materializeGit(captured.manifest, {
          branch: "main",
          message: "blocked",
          createdAt: CREATED_AT,
          leaseTimeoutMs: 20,
        });
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(ChronosError);
      expect((thrown as ChronosError).code).toBe("PROJECT_BUSY");
      expect(indexLeasePath(location.index_file)).toBe(lease.lockFile);
    } finally {
      lease.release();
    }
    const materialized = snapshotter.materializeGit(captured.manifest, {
      branch: "main",
      message: "unblocked",
      createdAt: CREATED_AT,
    });
    expect(materialized.commit_hash).toMatch(/^[0-9a-f]{40}$/u);
    expect(existsSync(lease.lockFile)).toBe(false);
  });

  it("materialises against a sha256 shadow repository", () => {
    const root = tempDir();
    const workspace = join(root, "workspace");
    mkdirSync(workspace, { recursive: true });
    write(workspace, "src/a.ts", "const a = 1;\n");
    const objectStore = join(root, "store");
    const gitDir = join(objectStore, "shadow.git");
    mkdirSync(join(objectStore), { recursive: true });
    const init = spawnSync("git", ["init", "--bare", "--quiet", "--object-format=sha256", gitDir], {
      encoding: "utf8",
      windowsHide: true,
    });
    expect(init.status).toBe(0);
    for (const [key, value] of [
      ["core.bare", "false"],
      ["core.worktree", workspace],
      ["core.autocrlf", "false"],
      ["core.fileMode", "false"],
    ] as const) {
      expect(git(gitDir, ["config", "--local", key, value])).toBe("");
    }
    const location: ShadowRepoLocation = {
      mode: "home",
      workspace,
      project_id: "prj_sha256_snapshot",
      object_store_dir: objectStore,
      git_dir: gitDir,
      index_file: join(objectStore, "shadow.index"),
    };
    const snapshotter = new WorkspaceSnapshotter({ location });
    expect(snapshotter.objectFormat).toBe("sha256");
    const captured = snapshotter.capture({ mode: "reconcile" });
    const tree = snapshotter.materializeGit(captured.manifest, {
      branch: "main",
      message: "sha256 checkpoint",
      createdAt: CREATED_AT,
    });
    expect(tree.tree_hash).toMatch(/^[0-9a-f]{64}$/u);
    expect(tree.commit_hash).toMatch(/^[0-9a-f]{64}$/u);
    expect(git(gitDir, ["ls-tree", "-r", tree.tree_hash])).toContain("src/a.ts");
    expect(inspectIndexFile(location.index_file, { objectFormat: "sha256" }).valid).toBe(true);
  });

  it("captures and materialises the full-scan fallback path with git add -A", () => {
    const { location } = setup({
      "src/a.ts": "const a = 1;\n",
      "README.md": "# readme\n",
    });
    const snapshotter = new WorkspaceSnapshotter({ location });
    const captured = snapshotter.capture({ mode: "full" });
    expect(captured.mode).toBe("full");
    // Full capture walks the tree like reconcile, while materialisation with
    // mode "full" delegates the tree write to git add -A as the fallback.
    const materialized = snapshotter.materializeGit(captured.manifest, {
      branch: "main",
      message: "full fallback",
      createdAt: CREATED_AT,
      mode: "full",
    });
    expect(materialized.mode).toBe("full");
    expect(materialized.entries).toBe(2);
    expect(materialized.index_rebuilt).toBe(true);
    expect(git(location.git_dir, ["ls-tree", "-r", materialized.tree_hash])).toContain("README.md");
    expect(git(location.git_dir, ["ls-tree", "-r", materialized.tree_hash])).toContain("src/a.ts");

    // The manifest path agrees with the fallback tree.
    const manifestTree = snapshotter.materializeGit(captured.manifest, {
      branch: "manifest-copy",
      message: "full fallback",
      createdAt: CREATED_AT,
    });
    expect(manifestTree.tree_hash).toBe(materialized.tree_hash);
    expect(() =>
      snapshotter.materializeGit(captured.manifest, {
        branch: "main",
        message: "bad timestamp",
        createdAt: Number.NaN,
      }),
    ).toThrowError(ChronosError);
  });

  it("supports the checkpointSnapshot convenience path and validates branch names", () => {
    const { workspace, location } = setup();
    const snapshotter = new WorkspaceSnapshotter({ location });
    snapshotter.capture({ mode: "reconcile" });
    write(workspace, "src/a.ts", "const a = 3;\n");
    const result = snapshotter.checkpointSnapshot({
      branch: "feature/hot-path",
      message: "convenience checkpoint",
      createdAt: CREATED_AT,
      captureMode: "incremental",
      changedPaths: ["src/a.ts"],
    });
    expect(result.capture.modified).toEqual(["src/a.ts"]);
    expect(result.git.ref).toBe("refs/chronos/feature/hot-path");
    expect(git(location.git_dir, ["rev-parse", "refs/chronos/feature/hot-path"])).toBe(
      result.git.commit_hash,
    );
    expect(validateBranchName("feature/hot-path")).toBe("feature/hot-path");
    for (const bad of ["", "../escape", "bad name", "-leading", "a.lock"]) {
      expect(() => validateBranchName(bad)).toThrowError(ChronosError);
    }
  });
});

describe("manifest sharding bounds", () => {
  it("keeps the incremental root write bounded as the file count grows", () => {
    const files: Record<string, string> = {};
    const count = 1200;
    for (let i = 0; i < count; i += 1) {
      files[`src/m${i % 20}/f${i}.ts`] = `export const f${i} = ${i};\n`;
    }
    const { workspace, location } = setup(files);
    const paths = snapshotStorePaths(location.object_store_dir);
    const snapshotter = new WorkspaceSnapshotter({ location });
    const first = snapshotter.capture({ mode: "reconcile" });
    expect(first.manifest.count).toBe(count);
    const shardFiles = readdirSync(paths.shardsDir);
    expect(shardFiles.length).toBeGreaterThan(MANIFEST_SHARDS / 2);
    const rootFile = join(paths.manifestsDir, `${first.snapshot_id}.json`);
    expect(readFileSync(rootFile, "utf8").length).toBeLessThan(20_000);
    expect(first.manifest_bytes_written).toBeGreaterThan(50_000);

    write(workspace, "src/m7/f7.ts", "export const f7 = 7000;\n");
    const incremental = snapshotter.capture({
      mode: "incremental",
      changedPaths: ["src/m7/f7.ts"],
    });
    expect(incremental.shards_written).toBe(1);
    expect(incremental.manifest_bytes_written).toBeLessThan(24_000);
    expect(loadManifest(paths, incremental.snapshot_id).count).toBe(count);
    expect(loadManifest(paths, incremental.snapshot_id).get("src/m7/f7.ts")?.size).toBe(
      "export const f7 = 7000;\n".length,
    );
  });

  it("reads .chronos/ignore rules and excludes .git and .chronos", () => {
    const { workspace, location } = setup({ "keep.ts": "keep\n" });
    write(workspace, ".chronos/ignore", "generated/\n*.secret\n!keep.secret\n");
    write(workspace, "generated/out.ts", "ignored\n");
    write(workspace, "drop.secret", "ignored\n");
    write(workspace, "keep.secret", "kept\n");
    write(workspace, ".git/HEAD", "ref: refs/heads/main\n");
    const snapshotter = new WorkspaceSnapshotter({ location });
    const result = snapshotter.capture({ mode: "reconcile" });
    expect(result.manifest.paths()).toEqual(["keep.secret", "keep.ts"]);
  });
});
