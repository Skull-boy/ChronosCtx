import { spawnSync } from "node:child_process";

/**
 * The git process boundary (roadmap §2.1).
 *
 * The default runner is deliberately not part of the package's public surface.
 * Exporting a function that forwards arbitrary argument vectors to `git` makes
 * every one of its arguments a potential option-injection vector; consumers get
 * `initShadowRepo`, which only ever passes fixed option lists plus validated
 * paths. Tests still inject a runner through the `runGit` option.
 */

export interface GitCommandResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error: string | null;
}

export interface GitRunOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  input?: string | Buffer;
}

export type GitRunner = (args: string[], options?: GitRunOptions) => GitCommandResult;

export const defaultGitRunner: GitRunner = (args, options = {}) => {
  const result = spawnSync("git", args, {
    encoding: "utf8",
    timeout: 10_000,
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(options.input === undefined ? {} : { input: options.input }),
  });
  return {
    status: result.status,
    stdout: typeof result.stdout === "string" ? result.stdout : "",
    stderr: typeof result.stderr === "string" ? result.stderr : "",
    error: result.error === undefined ? null : result.error.message,
  };
};
