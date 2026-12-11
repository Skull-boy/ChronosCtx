import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ChronosError } from "@chronos-ctx/shared-types";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertRepositoryProbe,
  detectWindowsDefender,
  type GitRunner,
  parseGitVersion,
  probeFilesystemCapabilities,
  probeGitVersion,
  probeRepository,
  probeSameDevice,
  probeWorkspaceGit,
} from "./probe.js";

const created: string[] = [];

function tempDir(prefix = "chronos-shadow-probe-"): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  created.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): void {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
  });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  }
}

function initRepo(dir: string, objectFormat?: "sha1" | "sha256"): void {
  mkdirSync(dir, { recursive: true });
  git(dir, ["init", "--quiet", `--object-format=${objectFormat ?? "sha1"}`]);
}

interface FakeResponse {
  status?: number;
  stdout?: string;
  stderr?: string;
}

function fakeGit(
  responses: Record<string, FakeResponse>,
  fallback: FakeResponse = { status: 128 },
): GitRunner {
  return (args) => {
    const key = args.join(" ");
    const response = responses[key] ?? fallback;
    return {
      status: response.status ?? 0,
      stdout: response.stdout ?? "",
      stderr: response.stderr ?? "",
      error: null,
    };
  };
}

afterEach(() => {
  for (const dir of created.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe("parseGitVersion", () => {
  it("parses platform-suffixed versions and enforces 2.30", () => {
    expect(parseGitVersion("git version 2.56.1")).toMatchObject({
      major: 2,
      minor: 56,
      patch: 1,
      ok: true,
    });
    expect(parseGitVersion("git version 2.39.3.windows.1")).toMatchObject({
      major: 2,
      minor: 39,
      patch: 3,
      ok: true,
    });
    expect(parseGitVersion("git version 2.29.4")?.ok).toBe(false);
    expect(parseGitVersion("git version 3.0.0")?.ok).toBe(true);
    expect(parseGitVersion("not git")).toBeNull();
  });

  it("reports a missing git binary rather than throwing", () => {
    const probe = probeGitVersion(
      () => ({ status: null, stdout: "", stderr: "", error: "spawn git ENOENT" }),
      {},
      "linux",
    );
    expect(probe.ok).toBe(false);
    expect(probe.version).toBeNull();
    expect(probe.error).toContain("ENOENT");
  });
});

describe("probeWorkspaceGit", () => {
  it("reads the worktree root, common dir and object format", () => {
    const info = probeWorkspaceGit("/ws", {
      runGit: fakeGit({
        "rev-parse --is-bare-repository": { stdout: "false\n" },
        "rev-parse --show-toplevel": { stdout: "/ws\n" },
        "rev-parse --absolute-git-dir": { stdout: "/ws/.git\n" },
        "rev-parse --git-common-dir": { stdout: ".git\n" },
        "config --local --get extensions.objectFormat": { status: 1 },
      }),
      platform: "linux",
    });

    expect(info).toMatchObject({
      is_git: true,
      worktree_root: resolve("/ws"),
      git_dir: join(resolve("/ws"), ".git"),
      git_common_dir: join(resolve("/ws"), ".git"),
      bare: false,
      object_format: "sha1",
    });
  });

  it("marks a non-repository as non-git but not as an error", () => {
    const info = probeWorkspaceGit("/ws", {
      runGit: fakeGit({}),
      platform: "linux",
    });
    expect(info).toMatchObject({
      is_git: false,
      worktree_root: null,
      bare: false,
      object_format: null,
    });
  });

  it("reports a bare repository", () => {
    const info = probeWorkspaceGit("/bare", {
      runGit: fakeGit({
        "rev-parse --is-bare-repository": { stdout: "true\n" },
        "rev-parse --show-toplevel": { status: 128 },
        "rev-parse --absolute-git-dir": { stdout: "/bare\n" },
        "rev-parse --git-common-dir": { stdout: "/bare\n" },
        "config --local --get extensions.objectFormat": { status: 1 },
      }),
    });
    expect(info.bare).toBe(true);
    expect(info.worktree_root).toBeNull();
  });
});

describe("filesystem capabilities", () => {
  it("detects writability, symlinks and exec bits without leaving .chronos behind", () => {
    const workspace = tempDir();
    const capabilities = probeFilesystemCapabilities(workspace);

    expect(capabilities.probed).toBe(true);
    expect(capabilities.writable).toBe(true);
    expect(capabilities.error).toBeNull();
    expect(typeof capabilities.symlinks).toBe("boolean");
    expect(typeof capabilities.exec_bit).toBe("boolean");
    expect(capabilities.chronos_dir).toBe(join(workspace, ".chronos"));
    expect(() => rmSync(join(workspace, ".chronos"))).toThrow();
  });

  it("reports a workspace whose .chronos path is a file", () => {
    const workspace = tempDir();
    mkdirSync(join(workspace, ".chronos"));
    const capabilities = probeFilesystemCapabilities(workspace);
    expect(capabilities.writable).toBe(true);
    expect(capabilities.probed).toBe(true);
  });
});

describe("probeSameDevice", () => {
  it("compares the device of existing paths", () => {
    const root = tempDir();
    const a = join(root, "a");
    const b = join(root, "b");
    mkdirSync(a);
    mkdirSync(b);

    const different = probeSameDevice(a, b, {
      stat: (path) => ({ dev: path === a ? 1 : 2 }),
    });
    expect(different.same).toBe(false);

    const same = probeSameDevice(a, b, { stat: () => ({ dev: 7 }) });
    expect(same.same).toBe(true);
  });

  it("treats differing Windows drive letters as different devices", () => {
    const probe = probeSameDevice("C:\\work", "D:\\chronos", { platform: "win32" });
    expect(probe.same).toBe(false);
  });
});

describe("detectWindowsDefender", () => {
  it("is not applicable off Windows", () => {
    expect(detectWindowsDefender({ platform: "linux" })).toEqual({
      present: null,
      detail: "not applicable",
    });
  });

  it("reports presence without judging it", () => {
    const present = detectWindowsDefender({
      platform: "win32",
      env: { ProgramData: "C:\\PD", ProgramFiles: "C:\\PF" },
      exists: (path) => path === "C:\\PD\\Microsoft\\Windows Defender\\Platform",
    });
    expect(present.present).toBe(true);

    const absent = detectWindowsDefender({
      platform: "win32",
      env: { ProgramData: "C:\\PD", ProgramFiles: "C:\\PF" },
      exists: () => false,
    });
    expect(absent.present).toBe(false);
  });
});

describe("probeRepository and assertions", () => {
  it("accepts a real local git workspace and reports alternates eligibility", () => {
    const root = tempDir();
    const workspace = join(root, "workspace");
    initRepo(workspace);
    const objectStore = join(root, "home", "objects", "prj_test");

    const probe = probeRepository({ workspace, objectStore });
    expect(probe.ok, probe.problems.join("; ")).toBe(true);
    expect(probe.git.ok).toBe(true);
    expect(probe.repository).toMatchObject({
      is_git: true,
      bare: false,
      object_format: "sha1",
    });
    expect(probe.repository.worktree_root).toBe(workspace);
    expect(probe.filesystem.same_device).toBe(true);
    expect(probe.alternates).toEqual({
      eligible: true,
      reason: "sha1 repository on the same local filesystem",
      path: join(workspace, ".git", "objects"),
    });
    expect(probe.capabilities.writable).toBe(true);
    if (process.platform !== "win32") {
      expect(probe.windows_defender.present).toBeNull();
    }
    expect(() => assertRepositoryProbe(probe)).not.toThrow();
  });

  it("inherits a sha1 object format for a repository that does not set one", () => {
    const root = tempDir();
    const workspace = join(root, "workspace");
    initRepo(workspace);
    const info = probeWorkspaceGit(workspace);
    expect(info.object_format).toBe("sha1");
  });

  it("does not offer alternates for a sha256 workspace", () => {
    const root = tempDir();
    const workspace = join(root, "workspace");
    initRepo(workspace, "sha256");
    const objectStore = join(root, "objects");

    const probe = probeRepository({ workspace, objectStore });
    expect(probe.repository.object_format).toBe("sha256");
    expect(probe.alternates.eligible).toBe(false);
    expect(probe.alternates.reason).toContain("sha256");
    expect(probe.ok, probe.problems.join("; ")).toBe(true);
  });

  it("refuses a bare workspace with UNSUPPORTED", () => {
    const root = tempDir();
    const bare = join(root, "bare.git");
    mkdirSync(bare);
    git(bare, ["init", "--bare", "--quiet"]);

    const probe = probeRepository({ workspace: bare, objectStore: join(root, "objects") });
    expect(probe.repository.bare).toBe(true);
    expect(probe.ok).toBe(false);
    try {
      assertRepositoryProbe(probe);
      throw new Error("expected a refusal");
    } catch (error) {
      expect(error).toBeInstanceOf(ChronosError);
      expect((error as ChronosError).code).toBe("UNSUPPORTED");
      expect((error as ChronosError).message).toContain("bare");
    }
  });

  it("refuses a synced workspace before writing to it", () => {
    const root = tempDir();
    const workspace = join(root, "Dropbox", "notes");
    mkdirSync(workspace, { recursive: true });
    const probe = probeRepository({ workspace, objectStore: join(root, "objects") });

    expect(probe.filesystem.workspace.kind).toBe("synced");
    expect(probe.capabilities.probed).toBe(false);
    expect(probe.problems.join("; ")).toContain("sync folder");
    expect(() => assertRepositoryProbe(probe)).toThrow(ChronosError);
  });

  it("refuses a synced object store", () => {
    const root = tempDir();
    const workspace = join(root, "workspace");
    initRepo(workspace);
    const objectStore = join(root, "Dropbox", "objects");
    const probe = probeRepository({ workspace, objectStore });

    expect(probe.filesystem.object_store?.kind).toBe("synced");
    expect(() => assertRepositoryProbe(probe)).toThrow(ChronosError);
  });

  it("refuses alternates when explicitly required and ineligible", () => {
    const root = tempDir();
    const workspace = join(root, "workspace");
    initRepo(workspace, "sha256");
    const probe = probeRepository({ workspace, objectStore: join(root, "objects") });

    expect(() => assertRepositoryProbe(probe, { requireAlternates: true })).toThrow(
      /alternates were requested/u,
    );
  });
});
