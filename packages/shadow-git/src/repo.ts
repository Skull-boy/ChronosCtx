import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { ChronosError } from "@chronos-ctx/shared-types";
import { gitBaseEnvironment } from "./env.js";
import {
  alternatesEligibility,
  assertRepositoryProbe,
  probeRepository,
  probeWorkspaceGit,
} from "./probe.js";
import { defaultGitRunner, type GitRunner } from "./runner.js";

/**
 * Shadow repository bootstrap (roadmap §2.1, ADR-0004, §4.4.1–§4.4.2).
 *
 * The repository is created with `init --bare` and immediately configured as a
 * non-bare repository with an external worktree. The user's `.git` is never
 * touched. Re-init is idempotent: config drift is rewritten, while a repository
 * whose object database cannot be opened is only replaced under `repair`.
 */

export type ObjectStoreMode = "home" | "portable";

export interface ShadowRepoLocation {
  mode: ObjectStoreMode;
  workspace: string;
  project_id: string;
  object_store_dir: string;
  git_dir: string;
  index_file: string;
}

export function shadowRepoLocation(input: {
  home: string;
  workspace: string;
  projectId: string;
  objectStore: ObjectStoreMode;
}): ShadowRepoLocation {
  if (
    input.projectId.length === 0 ||
    input.projectId.includes("/") ||
    input.projectId.includes("\\") ||
    input.projectId === "." ||
    input.projectId === ".."
  ) {
    throw new ChronosError("INVALID_REQUEST", `invalid project id for a shadow repository`, {
      details: { project_id: input.projectId },
    });
  }
  const objectStoreDir =
    input.objectStore === "portable"
      ? join(input.workspace, ".chronos", "objects")
      : join(input.home, "objects", input.projectId);
  return {
    mode: input.objectStore,
    workspace: input.workspace,
    project_id: input.projectId,
    object_store_dir: objectStoreDir,
    git_dir: join(objectStoreDir, "shadow.git"),
    index_file: join(objectStoreDir, "shadow.index"),
  };
}

/** §4.4.2 config written into the shadow repository's own config file. */
export const SHADOW_REPO_CONFIG: ReadonlyArray<readonly [string, string]> = [
  ["core.bare", "false"],
  ["core.autocrlf", "false"],
  ["core.eol", "lf"],
  ["core.fileMode", "false"],
  ["core.longpaths", "true"],
  ["core.untrackedCache", "true"],
  ["core.fsmonitor", "false"],
  ["core.precomposeUnicode", "true"],
  ["gc.auto", "0"],
  ["commit.gpgsign", "false"],
];

const INFO_EXCLUDE = [
  "# ChronosCtx shadow repository.",
  "# The workspace's own ignore rules do not apply; .chronos is infrastructure.",
  ".chronos/",
  "",
].join("\n");

function commandFailure(
  label: string,
  result: { status: number | null; stderr: string; error: string | null },
): ChronosError {
  return new ChronosError(
    "INTERNAL",
    `${label} failed: ${result.error ?? (result.stderr.trim() || `exit ${result.status}`)}`,
    { details: { exit_code: result.status } },
  );
}

function runChecked(
  runGit: GitRunner,
  args: string[],
  env: NodeJS.ProcessEnv,
  label: string,
): void {
  const result = runGit(args, { env });
  if (result.error !== null || result.status !== 0) throw commandFailure(label, result);
}

function runIgnoringFailure(runGit: GitRunner, args: string[], env: NodeJS.ProcessEnv): void {
  runGit(args, { env });
}

function configValue(
  runGit: GitRunner,
  gitDir: string,
  key: string,
  env: NodeJS.ProcessEnv,
): string | null {
  const result = runGit(["--git-dir", gitDir, "config", "--local", "--get", key], { env });
  if (result.error !== null || result.status !== 0) return null;
  const value = result.stdout.trim();
  return value.length === 0 ? null : value;
}

function applyConfig(
  location: ShadowRepoLocation,
  runGit: GitRunner,
  env: NodeJS.ProcessEnv,
): void {
  for (const [key, value] of SHADOW_REPO_CONFIG) {
    runChecked(
      runGit,
      ["--git-dir", location.git_dir, "config", "--local", "--replace-all", key, value],
      env,
      `git config ${key}`,
    );
  }
  runChecked(
    runGit,
    [
      "--git-dir",
      location.git_dir,
      "config",
      "--local",
      "--replace-all",
      "core.worktree",
      location.workspace,
    ],
    env,
    "git config core.worktree",
  );

  // `safe.directory` is protected config; the environment built by env.ts is
  // what actually protects git commands. Writing it here as well keeps an
  // operator inspecting `shadow.git/config` from being surprised.
  runIgnoringFailure(
    runGit,
    ["--git-dir", location.git_dir, "config", "--local", "--unset-all", "safe.directory"],
    env,
  );
  for (const directory of [location.workspace, location.object_store_dir]) {
    runChecked(
      runGit,
      ["--git-dir", location.git_dir, "config", "--local", "--add", "safe.directory", directory],
      env,
      "git config safe.directory",
    );
  }
}

function writeHooksAndExclude(location: ShadowRepoLocation): void {
  const hooks = join(location.git_dir, "hooks");
  mkdirSync(hooks, { recursive: true });
  for (const entry of readdirSync(hooks)) {
    rmSync(join(hooks, entry), { recursive: true, force: true });
  }
  const info = join(location.git_dir, "info");
  mkdirSync(info, { recursive: true });
  writeFileSync(join(info, "exclude"), INFO_EXCLUDE);
}

function writeAlternates(location: ShadowRepoLocation, alternate: string | null): void {
  const info = join(location.git_dir, "objects", "info");
  mkdirSync(info, { recursive: true });
  const file = join(info, "alternates");
  if (alternate === null) {
    rmSync(file, { force: true });
  } else {
    writeFileSync(file, `${alternate}\n`);
  }
}

export interface ShadowRepoInspection {
  location: ShadowRepoLocation;
  present: boolean;
  readable: boolean;
  corrupt: boolean;
  ok: boolean;
  reason: string | null;
  bare: boolean | null;
  worktree: string | null;
  alternates: string | null;
}

/** Read-only repository health check. It never repairs or creates anything. */
export function inspectShadowRepo(
  location: ShadowRepoLocation,
  options: { runGit?: GitRunner; env?: NodeJS.ProcessEnv } = {},
): ShadowRepoInspection {
  const runGit = options.runGit ?? defaultGitRunner;
  const env = gitBaseEnvironment(options.env);
  const present = existsSync(location.git_dir);
  const base = {
    location,
    present,
    readable: false,
    corrupt: false,
    ok: false,
    reason: null as string | null,
    bare: null as boolean | null,
    worktree: null as string | null,
    alternates: null as string | null,
  };

  if (!present) {
    return { ...base, reason: "shadow repository is missing" };
  }

  const required = ["HEAD", "config", "objects", "refs"];
  const missing = required.filter((entry) => !existsSync(join(location.git_dir, entry)));
  if (missing.length > 0) {
    return {
      ...base,
      corrupt: true,
      reason: `shadow repository is missing ${missing.join(", ")}`,
    };
  }

  const version = runGit(
    [
      "-c",
      `safe.directory=${location.git_dir}`,
      "--git-dir",
      location.git_dir,
      "rev-parse",
      "--git-dir",
    ],
    { env },
  );
  if (version.error !== null || version.status !== 0) {
    return {
      ...base,
      corrupt: true,
      reason: `git cannot open the shadow repository: ${version.error ?? version.stderr.trim()}`,
    };
  }

  const bare = configValue(runGit, location.git_dir, "core.bare", env);
  const worktree = configValue(runGit, location.git_dir, "core.worktree", env);
  let alternates: string | null = null;
  try {
    const text = readFileSync(
      join(location.git_dir, "objects", "info", "alternates"),
      "utf8",
    ).trim();
    alternates = text.length === 0 ? null : (text.split(/\r?\n/u)[0] ?? null);
  } catch {
    alternates = null;
  }

  const ok = bare === "false" && worktree === location.workspace;
  return {
    ...base,
    readable: true,
    ok,
    reason: ok
      ? null
      : `shadow repository config is invalid (core.bare=${bare ?? "unset"}, core.worktree=${worktree ?? "unset"})`,
    bare: bare === null ? null : bare === "true",
    worktree,
    alternates,
  };
}

export interface InitShadowRepoInput {
  home: string;
  workspace: string;
  projectId: string;
  objectStore?: ObjectStoreMode;
  repair?: boolean;
  /** Refuse to fall back to a self-contained store (ADR-0004 §4.4.1). */
  requireAlternates?: boolean;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  runGit?: GitRunner;
}

export interface InitShadowRepoResult {
  location: ShadowRepoLocation;
  created: boolean;
  repaired: boolean;
  alternates: boolean;
  inspection: ShadowRepoInspection;
  probe: ReturnType<typeof probeRepository>;
}

function moveDirectory(from: string, to: string): "rename" | "copy" {
  try {
    renameSync(from, to);
    return "rename";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
    cpSync(from, to, { recursive: true, verbatimSymlinks: true });
    return "copy";
  }
}

function removeDirectory(path: string): void {
  rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

export function initShadowRepo(input: InitShadowRepoInput): InitShadowRepoResult {
  const objectStore = input.objectStore ?? "home";
  const runGit = input.runGit ?? defaultGitRunner;
  const platform = input.platform ?? process.platform;
  const env = gitBaseEnvironment(input.env, platform);

  if (!existsSync(input.workspace) || !statSync(input.workspace).isDirectory()) {
    throw new ChronosError("INVALID_REQUEST", `workspace ${input.workspace} is not a directory`, {
      details: { workspace: input.workspace },
    });
  }

  const probe = probeRepository({
    workspace: input.workspace,
    objectStore: shadowRepoLocation({
      home: input.home,
      workspace: input.workspace,
      projectId: input.projectId,
      objectStore,
    }).object_store_dir,
    ...(input.env === undefined ? {} : { env: input.env }),
    platform,
    runGit,
  });
  assertRepositoryProbe(probe, { requireAlternates: input.requireAlternates === true });

  const location = shadowRepoLocation({
    home: input.home,
    workspace: probe.workspace,
    projectId: input.projectId,
    objectStore,
  });

  try {
    mkdirSync(location.object_store_dir, { recursive: true, mode: 0o700 });
    mkdirSync(join(location.workspace, ".chronos"), { recursive: true, mode: 0o700 });
  } catch (error) {
    throw new ChronosError(
      "UNSAFE_FILESYSTEM",
      `cannot create the shadow object store at ${location.object_store_dir}`,
      {
        hint: "Make the workspace writable or choose another object store location.",
        details: { error: error instanceof Error ? error.message : String(error) },
      },
    );
  }

  const before = inspectShadowRepo(location, {
    runGit,
    ...(input.env === undefined ? {} : { env: input.env }),
  });
  let created = false;
  let repaired = false;

  if (before.present && before.corrupt) {
    if (input.repair !== true) {
      throw new ChronosError(
        "UNSUPPORTED",
        `shadow repository at ${location.git_dir} is corrupt: ${before.reason ?? "unknown"}`,
        {
          hint: "Run `chronos doctor --repair` to rebuild the shadow repository.",
          details: { git_dir: location.git_dir, repair_required: true },
        },
      );
    }
    removeDirectory(location.git_dir);
    repaired = true;
  }

  if (!existsSync(join(location.git_dir, "HEAD"))) {
    mkdirSync(dirname(location.git_dir), { recursive: true, mode: 0o700 });
    runChecked(runGit, ["init", "--bare", "--quiet", location.git_dir], env, "git init --bare");
    created = true;
  }

  applyConfig(location, runGit, env);
  writeHooksAndExclude(location);
  writeAlternates(location, probe.alternates.eligible ? probe.alternates.path : null);

  const inspection = inspectShadowRepo(location, {
    runGit,
    ...(input.env === undefined ? {} : { env: input.env }),
  });
  if (!inspection.ok) {
    throw new ChronosError(
      "INTERNAL",
      `shadow repository at ${location.git_dir} is not usable after init: ${inspection.reason ?? "unknown"}`,
      { details: { git_dir: location.git_dir } },
    );
  }

  return {
    location,
    created,
    repaired,
    alternates: probe.alternates.eligible,
    inspection,
    probe,
  };
}

export interface MoveShadowRepoInput {
  from: ShadowRepoLocation;
  to: ShadowRepoLocation;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  runGit?: GitRunner;
  /** Injected in tests to exercise the cross-device copy path. */
  move_directory?: (from: string, to: string) => "rename" | "copy";
}

export interface MoveShadowRepoResult {
  location: ShadowRepoLocation;
  moved: boolean;
  alternates: boolean;
  inspection: ShadowRepoInspection;
}

/**
 * Move an object store between `home` and `portable`. The caller owns the
 * policy checks (live sessions, write leases); this function owns the file
 * operation and verifies the destination before deleting the source.
 */
export function moveShadowRepo(input: MoveShadowRepoInput): MoveShadowRepoResult {
  const runGit = input.runGit ?? defaultGitRunner;
  const platform = input.platform ?? process.platform;

  if (input.from.mode === input.to.mode) {
    return {
      location: input.from,
      moved: false,
      alternates:
        inspectShadowRepo(input.from, {
          runGit,
          ...(input.env === undefined ? {} : { env: input.env }),
        }).alternates !== null,
      inspection: inspectShadowRepo(input.from, {
        runGit,
        ...(input.env === undefined ? {} : { env: input.env }),
      }),
    };
  }

  const source = inspectShadowRepo(input.from, {
    runGit,
    ...(input.env === undefined ? {} : { env: input.env }),
  });
  if (!source.ok) {
    throw new ChronosError(
      "INVALID_REQUEST",
      `source shadow repository is not usable: ${source.reason ?? "unknown"}`,
      { details: { git_dir: input.from.git_dir } },
    );
  }
  if (existsSync(input.to.object_store_dir)) {
    throw new ChronosError(
      "CONFLICT",
      `target object store already exists at ${input.to.object_store_dir}`,
      { details: { target: input.to.object_store_dir } },
    );
  }

  mkdirSync(dirname(input.to.object_store_dir), { recursive: true, mode: 0o700 });
  const method = (input.move_directory ?? moveDirectory)(
    input.from.object_store_dir,
    input.to.object_store_dir,
  );

  const rollback = (): void => {
    try {
      if (method === "rename") {
        renameSync(input.to.object_store_dir, input.from.object_store_dir);
      } else {
        cpSync(input.to.object_store_dir, input.from.object_store_dir, {
          recursive: true,
          verbatimSymlinks: true,
        });
        removeDirectory(input.to.object_store_dir);
      }
    } catch {
      // The caller receives the original failure; rollback is best effort.
    }
  };

  try {
    const repository = probeWorkspaceGit(input.to.workspace, {
      ...(input.env === undefined ? {} : { base: input.env }),
      platform,
      runGit,
    });
    const workspaceFs = probeRepository({
      workspace: input.to.workspace,
      objectStore: input.to.object_store_dir,
      probeCapabilities: false,
      ...(input.env === undefined ? {} : { env: input.env }),
      platform,
      runGit,
    });
    const alternates = alternatesEligibility({
      repository,
      same_device: workspaceFs.filesystem.same_device,
      workspace_safe: workspaceFs.filesystem.workspace.safe,
      object_store_safe: workspaceFs.filesystem.object_store?.safe ?? true,
    });

    const env = gitBaseEnvironment(input.env, platform);
    applyConfig(input.to, runGit, env);
    writeAlternates(input.to, alternates.eligible ? alternates.path : null);

    const inspection = inspectShadowRepo(input.to, {
      runGit,
      ...(input.env === undefined ? {} : { env: input.env }),
    });
    if (!inspection.ok) throw new Error(inspection.reason ?? "destination is not usable");
    if (method === "copy") removeDirectory(input.from.object_store_dir);
    return { location: input.to, moved: true, alternates: alternates.eligible, inspection };
  } catch (error) {
    rollback();
    throw error instanceof ChronosError
      ? error
      : new ChronosError("INTERNAL", `moving the shadow repository failed: ${String(error)}`, {
          details: { from: input.from.object_store_dir, to: input.to.object_store_dir },
        });
  }
}
