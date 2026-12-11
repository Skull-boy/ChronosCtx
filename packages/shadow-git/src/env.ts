/**
 * Deterministic git environment (roadmap §4.4.2).
 *
 * A checkpoint must hash the same bytes on every OS, and a user's global git
 * configuration must never change what ChronosCtx records. Every git process
 * therefore runs with a pinned identity, dates, locale, and config scope. The
 * caller supplies `createdAt` for operations that write a commit; read-only
 * probes leave the author/committer variables unset.
 */

export interface GitEnvironmentInput {
  /** Absolute path to `<object_store>/shadow.git`. */
  gitDir: string;
  /** Absolute workspace root (`core.worktree`). */
  worktree: string;
  /** Absolute `GIT_INDEX_FILE`, outside the user's `.git`. */
  indexFile: string;
  /** Checkpoint timestamp in epoch milliseconds. */
  createdAt?: number;
  /** Read-only probes set `GIT_OPTIONAL_LOCKS=0`; writers leave it unset. */
  readOnly?: boolean;
  base?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}

export const GIT_IDENTITY = {
  name: "ChronosCtx",
  email: "chronos@localhost",
} as const;

function nullDevice(platform: NodeJS.Platform): string {
  return platform === "win32" ? "NUL" : "/dev/null";
}

function isoDate(createdAt: number): string {
  if (!Number.isFinite(createdAt)) {
    throw new TypeError(`createdAt must be a finite epoch-millisecond value, got ${createdAt}`);
  }
  return new Date(createdAt).toISOString();
}

/**
 * Environment for `git init` and other commands that run before the shadow
 * repository exists, so `GIT_DIR`/`GIT_WORK_TREE` must not be set yet.
 */
export function gitBaseEnvironment(
  base: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = nullDevice(platform);
  env.GIT_TERMINAL_PROMPT = "0";
  env.LC_ALL = "C";
  env.LANG = "C";
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  delete env.GIT_OPTIONAL_LOCKS;
  delete env.GIT_CONFIG_COUNT;
  return env;
}

/**
 * Full §4.4.2 environment. `safe.directory` is supplied through git's protected
 * command-scope config (`GIT_CONFIG_COUNT`), because a repository's own config
 * cannot override git's dubious-ownership guard.
 */
export function gitEnvironment(input: GitEnvironmentInput): NodeJS.ProcessEnv {
  const platform = input.platform ?? process.platform;
  const env = gitBaseEnvironment(input.base, platform);

  env.GIT_DIR = input.gitDir;
  env.GIT_WORK_TREE = input.worktree;
  env.GIT_INDEX_FILE = input.indexFile;
  env.GIT_AUTHOR_NAME = GIT_IDENTITY.name;
  env.GIT_AUTHOR_EMAIL = GIT_IDENTITY.email;
  env.GIT_COMMITTER_NAME = GIT_IDENTITY.name;
  env.GIT_COMMITTER_EMAIL = GIT_IDENTITY.email;

  if (input.createdAt !== undefined) {
    const date = isoDate(input.createdAt);
    env.GIT_AUTHOR_DATE = date;
    env.GIT_COMMITTER_DATE = date;
  }

  if (input.readOnly === true) env.GIT_OPTIONAL_LOCKS = "0";

  env.GIT_CONFIG_COUNT = "2";
  env.GIT_CONFIG_KEY_0 = "safe.directory";
  env.GIT_CONFIG_VALUE_0 = input.worktree;
  env.GIT_CONFIG_KEY_1 = "safe.directory";
  env.GIT_CONFIG_VALUE_1 = input.gitDir;

  return env;
}
