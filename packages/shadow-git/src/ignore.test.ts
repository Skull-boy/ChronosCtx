import { describe, expect, it } from "vitest";
import { IgnoreMatcher, parseIgnoreRule } from "./ignore.js";

describe("ignore matcher", () => {
  it("strips a long run of trailing slashes without backtracking", () => {
    const rule = parseIgnoreRule(`build${"/".repeat(10_000)}`);
    expect(rule?.directoryOnly).toBe(true);
    expect(rule?.source).toBe("build");
    const matcher = new IgnoreMatcher(rule === null ? [] : [rule]);
    expect(matcher.isIgnored("build", true)).toBe(true);
    expect(matcher.isIgnored("build", false)).toBe(false);
    expect(matcher.isIgnored("src/build", true)).toBe(true);
  });

  it("anchors leading slashes to the ignore root and honours later negation", () => {
    const anchored = IgnoreMatcher.fromPatterns("/debug.log\n");
    expect(anchored.isIgnored("debug.log", false)).toBe(true);
    expect(anchored.isIgnored("src/debug.log", false)).toBe(false);

    const wildcard = IgnoreMatcher.fromPatterns("*.log\n!keep.log\n");
    expect(wildcard.isIgnored("src/debug.log", false)).toBe(true);
    expect(wildcard.isIgnored("other.log", false)).toBe(true);
    expect(wildcard.isIgnored("keep.log", false)).toBe(false);
  });
});
