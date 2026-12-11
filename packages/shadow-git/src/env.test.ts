import { describe, expect, it } from "vitest";
import { GIT_IDENTITY, gitBaseEnvironment, gitEnvironment } from "./env.js";

describe("git environment", () => {
  it("pins every §4.4.2 variable and ignores the user's git scope", () => {
    const env = gitEnvironment({
      gitDir: "/home/me/.chronos-ctx/objects/prj/shadow.git",
      worktree: "/work/repo",
      indexFile: "/home/me/.chronos-ctx/objects/prj/shadow.index",
      createdAt: 0,
      base: { PATH: "/bin", HOME: "/home/me", GIT_DIR: "/wrong", GIT_OPTIONAL_LOCKS: "1" },
      platform: "linux",
    });

    expect(env.GIT_DIR).toBe("/home/me/.chronos-ctx/objects/prj/shadow.git");
    expect(env.GIT_WORK_TREE).toBe("/work/repo");
    expect(env.GIT_INDEX_FILE).toBe("/home/me/.chronos-ctx/objects/prj/shadow.index");
    expect(env.GIT_AUTHOR_NAME).toBe(GIT_IDENTITY.name);
    expect(env.GIT_AUTHOR_EMAIL).toBe(GIT_IDENTITY.email);
    expect(env.GIT_COMMITTER_NAME).toBe(GIT_IDENTITY.name);
    expect(env.GIT_COMMITTER_EMAIL).toBe(GIT_IDENTITY.email);
    expect(env.GIT_AUTHOR_DATE).toBe("1970-01-01T00:00:00.000Z");
    expect(env.GIT_COMMITTER_DATE).toBe(env.GIT_AUTHOR_DATE);
    expect(env.GIT_CONFIG_NOSYSTEM).toBe("1");
    expect(env.GIT_CONFIG_GLOBAL).toBe("/dev/null");
    expect(env.GIT_TERMINAL_PROMPT).toBe("0");
    expect(env.LC_ALL).toBe("C");
    expect(env.LANG).toBe("C");
    expect(env.GIT_OPTIONAL_LOCKS).toBeUndefined();
    expect(env.GIT_CONFIG_COUNT).toBe("2");
    expect(env.GIT_CONFIG_KEY_0).toBe("safe.directory");
    expect(env.GIT_CONFIG_VALUE_0).toBe("/work/repo");
    expect(env.GIT_CONFIG_KEY_1).toBe("safe.directory");
    expect(env.GIT_CONFIG_VALUE_1).toBe("/home/me/.chronos-ctx/objects/prj/shadow.git");
    expect(env.HOME).toBe("/home/me");
  });

  it("uses NUL on Windows and sets GIT_OPTIONAL_LOCKS for read-only probes", () => {
    const env = gitEnvironment({
      gitDir: "C:\\chronos\\shadow.git",
      worktree: "C:\\work",
      indexFile: "C:\\chronos\\shadow.index",
      readOnly: true,
      platform: "win32",
    });

    expect(env.GIT_CONFIG_GLOBAL).toBe("NUL");
    expect(env.GIT_OPTIONAL_LOCKS).toBe("0");
    expect(env.GIT_AUTHOR_DATE).toBeUndefined();
  });

  it("does not leak the caller's GIT_DIR into init commands", () => {
    const env = gitBaseEnvironment(
      { GIT_DIR: "/wrong", GIT_WORK_TREE: "/wrong", GIT_INDEX_FILE: "/wrong" },
      "linux",
    );
    expect(env.GIT_DIR).toBeUndefined();
    expect(env.GIT_WORK_TREE).toBeUndefined();
    expect(env.GIT_INDEX_FILE).toBeUndefined();
    expect(env.GIT_CONFIG_GLOBAL).toBe("/dev/null");
  });

  it("rejects a non-finite commit date", () => {
    expect(() =>
      gitEnvironment({
        gitDir: "/g",
        worktree: "/w",
        indexFile: "/i",
        createdAt: Number.NaN,
      }),
    ).toThrow(/finite/u);
  });
});
