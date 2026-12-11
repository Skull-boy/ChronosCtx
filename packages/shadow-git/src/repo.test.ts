import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChronosError } from "@chronos-ctx/shared-types";
import { afterEach, describe, expect, it } from "vitest";
import { initShadowRepo, inspectShadowRepo, moveShadowRepo, shadowRepoLocation } from "./repo.js";

const created: string[] = [];

function tempDir(prefix = "chronos-shadow-repo-"): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  created.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
  });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout;
}

function initRepo(dir: string, objectFormat: "sha1" | "sha256" = "sha1"): void {
  mkdirSync(dir, { recursive: true });
  git(dir, ["init", "--quiet", `--object-format=${objectFormat}`]);
}

function config(gitDir: string, key: string): string {
  return git(gitDir, ["--git-dir", gitDir, "config", "--local", "--get-all", key]).trim();
}

afterEach(() => {
  for (const dir of created.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe("initShadowRepo", () => {
  it("creates a home-mode repository with §4.4.2 config and no user-repo writes", () => {
    const root = tempDir();
    const workspace = join(root, "workspace");
    initRepo(workspace, "sha1");
    const home = join(root, "home");

    const refsBefore = git(workspace, ["for-each-ref"]);
    const result = initShadowRepo({
      home,
      workspace,
      projectId: "prj_0123456789",
      objectStore: "home",
    });

    expect(result.created).toBe(true);
    expect(result.repaired).toBe(false);
    expect(result.alternates).toBe(true);
    expect(result.location.git_dir).toBe(join(home, "objects", "prj_0123456789", "shadow.git"));
    expect(existsSync(join(result.location.git_dir, "HEAD"))).toBe(true);
    expect(existsSync(result.location.index_file)).toBe(false);
    expect(existsSync(join(workspace, ".chronos"))).toBe(true);

    expect(config(result.location.git_dir, "core.bare")).toBe("false");
    expect(config(result.location.git_dir, "core.worktree")).toBe(workspace);
    expect(config(result.location.git_dir, "core.autocrlf")).toBe("false");
    expect(config(result.location.git_dir, "core.eol")).toBe("lf");
    expect(config(result.location.git_dir, "core.fileMode")).toBe("false");
    expect(config(result.location.git_dir, "core.longpaths")).toBe("true");
    expect(config(result.location.git_dir, "core.untrackedCache")).toBe("true");
    expect(config(result.location.git_dir, "core.fsmonitor")).toBe("false");
    expect(config(result.location.git_dir, "core.precomposeUnicode")).toBe("true");
    expect(config(result.location.git_dir, "gc.auto")).toBe("0");
    expect(config(result.location.git_dir, "commit.gpgsign")).toBe("false");
    expect(config(result.location.git_dir, "safe.directory").split("\n")).toEqual([
      workspace,
      join(home, "objects", "prj_0123456789"),
    ]);

    expect(readdirSync(join(result.location.git_dir, "hooks"))).toEqual([]);
    expect(readFileSync(join(result.location.git_dir, "info", "exclude"), "utf8")).toContain(
      ".chronos/",
    );
    expect(
      readFileSync(join(result.location.git_dir, "objects", "info", "alternates"), "utf8").trim(),
    ).toBe(join(workspace, ".git", "objects"));

    // The user's repository is untouched: no refs, no index, no HEAD.
    expect(git(workspace, ["for-each-ref"])).toBe(refsBefore);
    expect(existsSync(join(workspace, ".git", "index"))).toBe(false);
  });

  it("creates a portable repository under the workspace", () => {
    const root = tempDir();
    const workspace = join(root, "workspace");
    initRepo(workspace);
    const result = initShadowRepo({
      home: join(root, "home"),
      workspace,
      projectId: "prj_portable",
      objectStore: "portable",
    });

    expect(result.location.object_store_dir).toBe(join(workspace, ".chronos", "objects"));
    expect(result.location.git_dir).toBe(join(workspace, ".chronos", "objects", "shadow.git"));
    expect(existsSync(join(workspace, ".chronos", "objects", "shadow.git", "HEAD"))).toBe(true);
  });

  it("works for a non-git workspace with a self-contained store", () => {
    const root = tempDir();
    const workspace = join(root, "notes");
    mkdirSync(workspace);
    const result = initShadowRepo({
      home: join(root, "home"),
      workspace,
      projectId: "prj_plain",
    });

    expect(result.created).toBe(true);
    expect(result.alternates).toBe(false);
    expect(existsSync(join(result.location.git_dir, "objects", "info", "alternates"))).toBe(false);
  });

  it("omits alternates for a sha256 workspace", () => {
    const root = tempDir();
    const workspace = join(root, "workspace");
    initRepo(workspace, "sha256");
    const result = initShadowRepo({
      home: join(root, "home"),
      workspace,
      projectId: "prj_sha256",
    });

    expect(result.alternates).toBe(false);
    expect(existsSync(join(result.location.git_dir, "objects", "info", "alternates"))).toBe(false);
  });

  it("refuses an ineligible store when alternates are explicitly required", () => {
    const root = tempDir();
    const workspace = join(root, "workspace");
    initRepo(workspace, "sha256");

    expect(() =>
      initShadowRepo({
        home: join(root, "home"),
        workspace,
        projectId: "prj_require_alternates",
        requireAlternates: true,
      }),
    ).toThrow(/alternates were requested/u);
  });

  it("is idempotent and repairs config drift without losing unknown config", () => {
    const root = tempDir();
    const workspace = join(root, "workspace");
    initRepo(workspace);
    const home = join(root, "home");
    const first = initShadowRepo({ home, workspace, projectId: "prj_idem" });

    git(first.location.git_dir, [
      "--git-dir",
      first.location.git_dir,
      "config",
      "--local",
      "core.autocrlf",
      "true",
    ]);
    git(first.location.git_dir, [
      "--git-dir",
      first.location.git_dir,
      "config",
      "--local",
      "chronos.keep",
      "yes",
    ]);

    const second = initShadowRepo({ home, workspace, projectId: "prj_idem" });
    expect(second.created).toBe(false);
    expect(second.repaired).toBe(false);
    expect(config(first.location.git_dir, "core.autocrlf")).toBe("false");
    expect(config(first.location.git_dir, "chronos.keep")).toBe("yes");
  });

  it("refuses a corrupt repository unless repair is requested", () => {
    const root = tempDir();
    const workspace = join(root, "workspace");
    initRepo(workspace);
    const home = join(root, "home");
    const first = initShadowRepo({ home, workspace, projectId: "prj_repair" });
    rmSync(join(first.location.git_dir, "HEAD"));

    const inspection = inspectShadowRepo(first.location);
    expect(inspection.ok).toBe(false);
    expect(inspection.corrupt).toBe(true);

    try {
      initShadowRepo({ home, workspace, projectId: "prj_repair" });
      throw new Error("expected a refusal");
    } catch (error) {
      expect(error).toBeInstanceOf(ChronosError);
      expect((error as ChronosError).code).toBe("UNSUPPORTED");
      expect((error as ChronosError).details).toMatchObject({ repair_required: true });
    }

    const repaired = initShadowRepo({ home, workspace, projectId: "prj_repair", repair: true });
    expect(repaired.repaired).toBe(true);
    expect(repaired.created).toBe(true);
    expect(inspectShadowRepo(repaired.location).ok).toBe(true);
  });

  it("refuses a synced workspace and a synced object store", () => {
    const root = tempDir();
    const syncedWorkspace = join(root, "Dropbox", "notes");
    mkdirSync(syncedWorkspace, { recursive: true });
    expect(() =>
      initShadowRepo({
        home: join(root, "home"),
        workspace: syncedWorkspace,
        projectId: "prj_sync_ws",
      }),
    ).toThrow(ChronosError);

    const workspace = join(root, "workspace");
    initRepo(workspace);
    expect(() =>
      initShadowRepo({
        home: join(root, "OneDrive", "home"),
        workspace,
        projectId: "prj_sync_home",
      }),
    ).toThrow(ChronosError);
  });

  it("refuses a bare workspace", () => {
    const root = tempDir();
    const bare = join(root, "bare.git");
    mkdirSync(bare);
    git(bare, ["init", "--bare", "--quiet"]);
    expect(() =>
      initShadowRepo({ home: join(root, "home"), workspace: bare, projectId: "prj_bare" }),
    ).toThrow(/bare/u);
  });
});

describe("moveShadowRepo", () => {
  it("moves a store between home and portable and verifies the destination", () => {
    const root = tempDir();
    const workspace = join(root, "workspace");
    initRepo(workspace);
    const home = join(root, "home");
    const projectId = "prj_move";
    const first = initShadowRepo({ home, workspace, projectId, objectStore: "home" });

    const toPortable = shadowRepoLocation({ home, workspace, projectId, objectStore: "portable" });
    const moved = moveShadowRepo({ from: first.location, to: toPortable });

    expect(moved.moved).toBe(true);
    expect(moved.inspection.ok).toBe(true);
    expect(existsSync(first.location.object_store_dir)).toBe(false);
    expect(existsSync(join(toPortable.git_dir, "HEAD"))).toBe(true);
    expect(config(toPortable.git_dir, "core.worktree")).toBe(workspace);
    expect(existsSync(join(toPortable.git_dir, "objects", "info", "alternates"))).toBe(true);

    const toHome = shadowRepoLocation({ home, workspace, projectId, objectStore: "home" });
    const back = moveShadowRepo({ from: toPortable, to: toHome });
    expect(back.moved).toBe(true);
    expect(existsSync(join(toHome.git_dir, "HEAD"))).toBe(true);
    expect(existsSync(toPortable.object_store_dir)).toBe(false);
  });

  it("removes the source after the cross-device copy path", () => {
    const root = tempDir();
    const workspace = join(root, "workspace");
    initRepo(workspace);
    const home = join(root, "home");
    const projectId = "prj_copy";
    const first = initShadowRepo({ home, workspace, projectId });
    const target = shadowRepoLocation({ home, workspace, projectId, objectStore: "portable" });

    const moved = moveShadowRepo({
      from: first.location,
      to: target,
      move_directory: (from, to) => {
        cpSync(from, to, { recursive: true, verbatimSymlinks: true });
        return "copy";
      },
    });

    expect(moved.moved).toBe(true);
    expect(existsSync(first.location.object_store_dir)).toBe(false);
    expect(existsSync(join(target.git_dir, "HEAD"))).toBe(true);
  });

  it("refuses a target that already exists", () => {
    const root = tempDir();
    const workspace = join(root, "workspace");
    initRepo(workspace);
    const home = join(root, "home");
    const projectId = "prj_conflict";
    const first = initShadowRepo({ home, workspace, projectId });
    const target = shadowRepoLocation({ home, workspace, projectId, objectStore: "portable" });
    mkdirSync(target.object_store_dir, { recursive: true });

    expect(() => moveShadowRepo({ from: first.location, to: target })).toThrow(/already exists/u);
  });
});
