import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve, win32 } from "node:path";
import { ChronosError } from "@chronos-ctx/shared-types";
import { gitBaseEnvironment } from "./env.js";
import {
  type FilesystemClassification,
  probeFilesystem,
  probeWritableDirectory,
} from "./filesystem.js";

/**
 * Repository and capability probe (roadmap §2.1, ADR-0004).
 *
 * The shadow repository is only safe when git is new enough, the workspace is
 * not a bare repository, both paths are on local storage, and `.chronos` can
 * actually be written. `alternates` is narrower still: it is legal only for a
 * sha1 user repository on the same filesystem as the object store. Everything
 * the probe decides is reported, so `chronos doctor` and the CLI can explain a
 * refusal instead of failing with a bare git error.
 */

export const MIN_GIT_VERSION = { major: 2, minor: 30, patch: 0 } as const;

export interface GitVersion {
  major: number;
  minor: number;
  patch: number;
  raw: string;
  ok: boolean;
}

export interface GitCommandResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error: string | null;
}

export interface GitRunOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

export type GitRunner = (args: string[], options?: GitRunOptions) => GitCommandResult;

export const defaultGitRunner: GitRunner = (args, options = {}) => {
  const result = spawnSync("git", args, {
    encoding: "utf8",
    timeout: 10_000,
    windowsHide: true,
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    ...(options.env === undefined ? {} : { env: options.env }),
  });
  return {
    status: result.status,
    stdout: typeof result.stdout === "string" ? result.stdout : "",
    stderr: typeof result.stderr === "string" ? result.stderr : "",
    error: result.error === undefined ? null : result.error.message,
  };
};

export function parseGitVersion(output: string): GitVersion | null {
  const match = /git version (\d+)\.(\d+)(?:\.(\d+))?/u.exec(output);
  if (match === null) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3] ?? 0);
  const ok =
    major > MIN_GIT_VERSION.major ||
    (major === MIN_GIT_VERSION.major && minor > MIN_GIT_VERSION.minor) ||
    (major === MIN_GIT_VERSION.major &&
      minor === MIN_GIT_VERSION.minor &&
      patch >= MIN_GIT_VERSION.patch);
  return { major, minor, patch, raw: match[0], ok };
}

export interface GitVersionProbe {
  version: GitVersion | null;
  output: string;
  error: string | null;
  ok: boolean;
}

export function probeGitVersion(
  runGit: GitRunner = defaultGitRunner,
  base: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): GitVersionProbe {
  const result = runGit(["--version"], { env: gitBaseEnvironment(base, platform) });
  const output = result.stdout.trim();
  if (result.error !== null || result.status !== 0) {
    return {
      version: null,
      output,
      error: result.error ?? (result.stderr.trim() || `git --version exited ${result.status}`),
      ok: false,
    };
  }
  const version = parseGitVersion(output);
  return {
    version,
    output,
    error: version === null ? `unrecognised git version output: ${output}` : null,
    ok: version?.ok ?? false,
  };
}

export type ObjectFormat = "sha1" | "sha256";

export interface WorkspaceGitInfo {
  is_git: boolean;
  worktree_root: string | null;
  git_dir: string | null;
  git_common_dir: string | null;
  bare: boolean;
  object_format: ObjectFormat | null;
  error: string | null;
}

function outputOf(result: GitCommandResult): string | null {
  if (result.error !== null || result.status !== 0) return null;
  const value = result.stdout.trim();
  return value.length === 0 ? null : value;
}

function resolveMaybeRelative(base: string, value: string): string {
  return resolve(base, value);
}

export function probeWorkspaceGit(
  workspace: string,
  options: { runGit?: GitRunner; base?: NodeJS.ProcessEnv; platform?: NodeJS.Platform } = {},
): WorkspaceGitInfo {
  const runGit = options.runGit ?? defaultGitRunner;
  const env = gitBaseEnvironment(options.base, options.platform);
  env.GIT_CONFIG_COUNT = "1";
  env.GIT_CONFIG_KEY_0 = "safe.directory";
  env.GIT_CONFIG_VALUE_0 = workspace;
  const run = (args: string[]): GitCommandResult => runGit(args, { cwd: workspace, env });

  const bare = outputOf(run(["rev-parse", "--is-bare-repository"]));
  if (bare === null) {
    // Not a git repository (or an unreadable one). Git is optional by design:
    // the shadow store is allowed to be self-contained.
    return {
      is_git: false,
      worktree_root: null,
      git_dir: null,
      git_common_dir: null,
      bare: false,
      object_format: null,
      error: null,
    };
  }

  const isBare = bare === "true";
  const worktreeRoot = isBare ? null : outputOf(run(["rev-parse", "--show-toplevel"]));
  const gitDirRaw = outputOf(run(["rev-parse", "--absolute-git-dir"]));
  const commonRaw = outputOf(run(["rev-parse", "--git-common-dir"]));
  const configuredFormat = outputOf(run(["config", "--local", "--get", "extensions.objectFormat"]));

  const objectFormat: ObjectFormat | null =
    configuredFormat === null || configuredFormat === "sha1"
      ? "sha1"
      : configuredFormat === "sha256"
        ? "sha256"
        : null;

  return {
    is_git: true,
    worktree_root: worktreeRoot === null ? null : canonical(worktreeRoot),
    git_dir: gitDirRaw === null ? null : canonical(resolveMaybeRelative(workspace, gitDirRaw)),
    git_common_dir:
      commonRaw === null ? null : canonical(resolveMaybeRelative(workspace, commonRaw)),
    bare: isBare,
    object_format: objectFormat,
    error: null,
  };
}

export interface FilesystemCapabilities {
  chronos_dir: string;
  probed: boolean;
  writable: boolean;
  error: string | null;
  symlinks: boolean;
  exec_bit: boolean;
}

/**
 * Probe `.chronos` writability, symlink creation and the executable bit on the
 * workspace filesystem. If `.chronos` did not exist, it is removed again so a
 * read-only probe leaves no trace; project bootstrap creates it for real.
 */
export function probeFilesystemCapabilities(workspace: string): FilesystemCapabilities {
  const chronosDir = join(workspace, ".chronos");
  const existed = existsSync(chronosDir);
  let created = false;

  const cleanup = (): void => {
    if (!created) return;
    try {
      rmdirSync(chronosDir);
    } catch {
      // Another writer populated it; refusing to delete their data is correct.
    }
  };

  try {
    if (!existed) {
      mkdirSync(chronosDir, { recursive: true, mode: 0o700 });
      created = true;
    }
    const write = probeWritableDirectory(chronosDir);
    if (!write.ok) {
      cleanup();
      return {
        chronos_dir: chronosDir,
        probed: true,
        writable: false,
        error: write.error,
        symlinks: false,
        exec_bit: false,
      };
    }

    const scratch = mkdtempSync(join(chronosDir, "probe-"));
    try {
      const executable = join(scratch, "exec");
      writeFileSync(executable, "", { mode: 0o755 });
      const execBit = (statSync(executable).mode & 0o111) !== 0;

      let symlinks = false;
      try {
        const link = join(scratch, "link");
        symlinkSync(executable, link);
        symlinks = lstatSync(link).isSymbolicLink();
      } catch {
        symlinks = false;
      }

      return {
        chronos_dir: chronosDir,
        probed: true,
        writable: true,
        error: null,
        symlinks,
        exec_bit: execBit,
      };
    } finally {
      rmSync(scratch, { recursive: true, force: true });
      cleanup();
    }
  } catch (error) {
    cleanup();
    return {
      chronos_dir: chronosDir,
      probed: true,
      writable: false,
      error: error instanceof Error ? error.message : String(error),
      symlinks: false,
      exec_bit: false,
    };
  }
}

export function nearestExistingAncestor(path: string): string | null {
  let current = resolve(path);
  for (;;) {
    if (existsSync(current)) return current;
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

export interface SameDeviceProbe {
  same: boolean | null;
  a_device: number | null;
  b_device: number | null;
  a_path: string | null;
  b_path: string | null;
}

/**
 * Compare the device id of the nearest existing ancestor of each path. On
 * Windows `stat.dev` is not a reliable volume identifier on every Node build,
 * so a differing drive letter is treated as a different device first.
 */
export function probeSameDevice(
  a: string,
  b: string,
  options: { platform?: NodeJS.Platform; stat?: (path: string) => { dev: number } } = {},
): SameDeviceProbe {
  const platform = options.platform ?? process.platform;
  const stat = options.stat ?? ((path: string) => statSync(path));

  if (platform === "win32") {
    const rootA = win32.parse(win32.resolve(a)).root.toLowerCase();
    const rootB = win32.parse(win32.resolve(b)).root.toLowerCase();
    if (rootA.length > 0 && rootB.length > 0 && rootA !== rootB) {
      return { same: false, a_device: null, b_device: null, a_path: a, b_path: b };
    }
  }

  const aPath = nearestExistingAncestor(a);
  const bPath = nearestExistingAncestor(b);
  if (aPath === null || bPath === null) {
    return { same: null, a_device: null, b_device: null, a_path: aPath, b_path: bPath };
  }

  try {
    const aDevice = stat(aPath).dev;
    const bDevice = stat(bPath).dev;
    return {
      same: aDevice === bDevice,
      a_device: aDevice,
      b_device: bDevice,
      a_path: aPath,
      b_path: bPath,
    };
  } catch {
    return { same: null, a_device: null, b_device: null, a_path: aPath, b_path: bPath };
  }
}

export interface WindowsDefenderReport {
  present: boolean | null;
  detail: string;
}

/** Reported, never judged: Defender's filter drivers change latency, not correctness. */
export function detectWindowsDefender(
  options: {
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
    exists?: (path: string) => boolean;
  } = {},
): WindowsDefenderReport {
  const platform = options.platform ?? process.platform;
  if (platform !== "win32") return { present: null, detail: "not applicable" };

  const env = options.env ?? process.env;
  const exists = options.exists ?? existsSync;
  const programData = env.ProgramData ?? "C:\\ProgramData";
  const programFiles = env.ProgramFiles ?? "C:\\Program Files";
  const candidates = [
    win32.join(programData, "Microsoft", "Windows Defender", "Platform"),
    win32.join(programFiles, "Windows Defender", "MsMpEng.exe"),
  ];
  const found = candidates.find((candidate) => exists(candidate));
  return found === undefined
    ? { present: false, detail: "Windows Defender files not found" }
    : { present: true, detail: `found ${found}` };
}

export interface AlternatesEligibility {
  eligible: boolean;
  reason: string;
  path: string | null;
}

export function alternatesEligibility(input: {
  repository: WorkspaceGitInfo;
  same_device: boolean | null;
  workspace_safe: boolean;
  object_store_safe: boolean;
}): AlternatesEligibility {
  const { repository } = input;
  if (!repository.is_git) {
    return { eligible: false, reason: "workspace is not a git repository", path: null };
  }
  if (repository.git_common_dir === null) {
    return { eligible: false, reason: "workspace git common directory is unknown", path: null };
  }
  if (repository.object_format !== "sha1") {
    return {
      eligible: false,
      reason: `workspace object format is ${repository.object_format ?? "unknown"}, not sha1`,
      path: null,
    };
  }
  if (!input.workspace_safe || !input.object_store_safe) {
    return {
      eligible: false,
      reason: "workspace or object store is not on local storage",
      path: null,
    };
  }
  if (input.same_device !== true) {
    return {
      eligible: false,
      reason:
        input.same_device === false
          ? "workspace and object store are on different filesystems"
          : "workspace and object store device could not be determined",
      path: null,
    };
  }
  return {
    eligible: true,
    reason: "sha1 repository on the same local filesystem",
    path: join(repository.git_common_dir, "objects"),
  };
}

export interface RepositoryProbeInput {
  workspace: string;
  objectStore?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  runGit?: GitRunner;
  /** Capability probes write a scratch file; skip them for a pure inspection. */
  probeCapabilities?: boolean;
}

export interface RepositoryProbe {
  workspace: string;
  git: GitVersionProbe;
  repository: WorkspaceGitInfo;
  filesystem: {
    workspace: FilesystemClassification;
    object_store: FilesystemClassification | null;
    same_device: boolean | null;
  };
  capabilities: FilesystemCapabilities;
  alternates: AlternatesEligibility;
  windows_defender: WindowsDefenderReport;
  problems: string[];
  ok: boolean;
}

function canonical(path: string): string {
  const resolved = resolve(path);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

export function probeRepository(input: RepositoryProbeInput): RepositoryProbe {
  const platform = input.platform ?? process.platform;
  const env = input.env ?? process.env;
  const workspace = canonical(input.workspace);
  const objectStore = input.objectStore === undefined ? null : canonical(input.objectStore);

  const workspaceFs = probeFilesystem(workspace, {
    platform,
    env,
    probeWrite: false,
  });
  const objectStoreFs =
    objectStore === null
      ? null
      : probeFilesystem(objectStore, {
          platform,
          env,
          probeWrite: false,
        });

  const sameDevice =
    objectStore === null ? null : probeSameDevice(workspace, objectStore, { platform }).same;

  const filesystemSafe = workspaceFs.safe && (objectStoreFs === null || objectStoreFs.safe);
  const shouldProbeCapabilities = input.probeCapabilities !== false && filesystemSafe;
  const capabilities: FilesystemCapabilities = shouldProbeCapabilities
    ? probeFilesystemCapabilities(workspace)
    : {
        chronos_dir: join(workspace, ".chronos"),
        probed: false,
        writable: false,
        error: filesystemSafe ? "capability probe skipped" : "filesystem is not safe",
        symlinks: false,
        exec_bit: false,
      };

  const git = probeGitVersion(input.runGit ?? defaultGitRunner, env, platform);
  const repository = probeWorkspaceGit(workspace, {
    ...(input.runGit === undefined ? {} : { runGit: input.runGit }),
    base: env,
    platform,
  });
  const alternates = alternatesEligibility({
    repository,
    same_device: sameDevice,
    workspace_safe: workspaceFs.safe,
    object_store_safe: objectStoreFs?.safe ?? true,
  });

  const problems: string[] = [];
  if (!git.ok) {
    problems.push(
      git.error ?? `git ${MIN_GIT_VERSION.major}.${MIN_GIT_VERSION.minor}+ is required`,
    );
  }
  if (!workspaceFs.safe) {
    problems.push(`workspace: ${workspaceFs.evidence}`);
  }
  if (objectStoreFs !== null && !objectStoreFs.safe) {
    problems.push(`object store: ${objectStoreFs.evidence}`);
  }
  if (!capabilities.writable && shouldProbeCapabilities) {
    problems.push(`.chronos is not writable: ${capabilities.error ?? "unknown error"}`);
  }
  if (repository.bare) {
    problems.push("workspace is a bare git repository; checkpoints need a worktree");
  }

  return {
    workspace,
    git,
    repository,
    filesystem: {
      workspace: workspaceFs,
      object_store: objectStoreFs,
      same_device: sameDevice,
    },
    capabilities,
    alternates,
    windows_defender: detectWindowsDefender({ platform, env }),
    problems,
    ok: problems.length === 0,
  };
}

export interface AssertRepositoryOptions {
  requireAlternates?: boolean;
}

function unsafeClassification(probe: RepositoryProbe): ChronosError {
  const workspace = probe.filesystem.workspace;
  const objectStore = probe.filesystem.object_store;
  const bad = !workspace.safe ? workspace : objectStore;
  return new ChronosError(
    "UNSAFE_FILESYSTEM",
    `${bad?.path ?? probe.workspace} is not on a supported local filesystem (${bad?.evidence ?? "unknown"})`,
    {
      ...(bad?.remediation === undefined ? {} : { hint: bad.remediation }),
      details: {
        workspace: workspace.path,
        workspace_kind: workspace.kind,
        object_store: objectStore?.path ?? null,
        object_store_kind: objectStore?.kind ?? null,
      },
    },
  );
}

/** Convert a probe report into the refusal a caller would otherwise hit later. */
export function assertRepositoryProbe(
  probe: RepositoryProbe,
  options: AssertRepositoryOptions = {},
): RepositoryProbe {
  if (probe.git.version === null) {
    throw new ChronosError("UNSUPPORTED", probe.git.error ?? "git is not installed", {
      hint: "Install git 2.30 or newer and ensure it is on PATH.",
      details: { output: probe.git.output },
    });
  }
  if (!probe.git.ok) {
    throw new ChronosError(
      "UNSUPPORTED",
      `git ${probe.git.version.major}.${probe.git.version.minor}.${probe.git.version.patch} is older than 2.30`,
      { hint: "Upgrade git to 2.30 or newer." },
    );
  }
  if (!probe.filesystem.workspace.safe) throw unsafeClassification(probe);
  if (probe.filesystem.object_store !== null && !probe.filesystem.object_store.safe) {
    throw unsafeClassification(probe);
  }
  if (probe.repository.bare) {
    throw new ChronosError("UNSUPPORTED", "workspace is a bare git repository", {
      hint: "Point ChronosCtx at a working tree, not a bare repository.",
      details: { workspace: probe.workspace, git_dir: probe.repository.git_dir },
    });
  }
  if (probe.capabilities.probed && !probe.capabilities.writable) {
    throw new ChronosError(
      "UNSAFE_FILESYSTEM",
      `${probe.capabilities.chronos_dir} is not writable (${probe.capabilities.error ?? "unknown error"})`,
      {
        hint: "Make the workspace writable, or move it to a local disk.",
        details: { path: probe.capabilities.chronos_dir },
      },
    );
  }
  if (options.requireAlternates === true && !probe.alternates.eligible) {
    throw new ChronosError(
      "UNSAFE_FILESYSTEM",
      `alternates were requested but are not eligible: ${probe.alternates.reason}`,
      {
        hint: "Use a sha1 workspace on the same local filesystem, or run without alternates.",
        details: {
          workspace: probe.workspace,
          same_device: probe.filesystem.same_device,
        },
      },
    );
  }
  return probe;
}
