import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Workspace ignore matcher (roadmap §4.4.3).
 *
 * The shadow repository's `info/exclude` handles the fixed infrastructure
 * paths, but the manifest walker has to agree with git about `.gitignore`
 * before a tree is materialised from it. This is deliberately a small subset
 * of gitignore grammar (`*`, `**`, `?`, directory rules and later-rule
 * negation); the two paths are checked for agreement by the materialisation
 * equivalence test rather than assumed.
 */

export interface IgnoreRule {
  readonly source: string;
  readonly negated: boolean;
  readonly directoryOnly: boolean;
  readonly basenameOnly: boolean;
  readonly regex: RegExp;
}

function escapeRegex(value: string): string {
  return value.replace(/[\\^$.*+?()[\]{}|]/gu, "\\$&");
}

/** Translate a gitignore glob (already stripped of leading slash) to a regex body. */
export function gitignoreGlobToRegex(pattern: string): RegExp {
  let out = "";
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i];
    if (ch === undefined) break;
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        if (pattern[i + 2] === "/") {
          out += "(?:.*/)?";
          i += 3;
          continue;
        }
        out += ".*";
        i += 2;
        continue;
      }
      out += "[^/]*";
      i += 1;
      continue;
    }
    if (ch === "?") {
      out += "[^/]";
      i += 1;
      continue;
    }
    out += escapeRegex(ch);
    i += 1;
  }
  return new RegExp(`^${out}$`, "u");
}

export function parseIgnoreRule(line: string): IgnoreRule | null {
  let source = line.replace(/\r$/u, "").trim();
  if (source.length === 0 || source.startsWith("#")) return null;
  let negated = false;
  if (source.startsWith("!")) {
    negated = true;
    source = source.slice(1);
  }
  if (source.startsWith("\\#") || source.startsWith("\\!")) source = source.slice(1);
  let directoryOnly = false;
  if (source.endsWith("/")) {
    directoryOnly = true;
    // Strip trailing slashes with an index scan instead of a quantified regex;
    // user-controlled ignore files must not be able to trigger polynomial
    // backtracking on long runs of "/" (CodeQL js/polynomial-redos).
    let end = source.length;
    while (end > 0 && source.charCodeAt(end - 1) === 47) end -= 1;
    source = source.slice(0, end);
  }
  // A leading slash anchors the rule to the ignore file's directory. Without
  // remembering that, `/debug.log` would be misread as an unanchored basename
  // rule and match `src/debug.log` too.
  const anchored = source.startsWith("/");
  if (anchored) source = source.slice(1);
  if (source.length === 0) return null;
  const basenameOnly = !anchored && !source.includes("/");
  return {
    source,
    negated,
    directoryOnly,
    basenameOnly,
    regex: gitignoreGlobToRegex(source),
  };
}

export function parseIgnoreRules(text: string): IgnoreRule[] {
  const rules: IgnoreRule[] = [];
  for (const line of text.split(/\r?\n/u)) {
    const rule = parseIgnoreRule(line);
    if (rule !== null) rules.push(rule);
  }
  return rules;
}

function matchesRule(rule: IgnoreRule, relativePath: string, isDirectory: boolean): boolean {
  if (rule.directoryOnly && !isDirectory) return false;
  if (rule.basenameOnly) {
    const slash = relativePath.lastIndexOf("/");
    const basename = slash === -1 ? relativePath : relativePath.slice(slash + 1);
    return rule.regex.test(basename);
  }
  return rule.regex.test(relativePath);
}

export class IgnoreMatcher {
  private readonly rules: readonly IgnoreRule[];

  public constructor(rules: readonly IgnoreRule[]) {
    this.rules = rules;
  }

  public static fromPatterns(patterns: string): IgnoreMatcher {
    return new IgnoreMatcher(parseIgnoreRules(patterns));
  }

  /** Read `<workspace>/.gitignore` and `<workspace>/.chronos/ignore` fresh. */
  public static fromWorkspace(workspace: string): IgnoreMatcher {
    const chunks: string[] = [];
    for (const file of [join(workspace, ".gitignore"), join(workspace, ".chronos", "ignore")]) {
      if (!existsSync(file)) continue;
      try {
        chunks.push(readFileSync(file, "utf8"));
      } catch {
        // A transiently unreadable ignore file is handled as "no rules"; the
        // reconciliation path will report drift if it changed.
      }
    }
    return new IgnoreMatcher(parseIgnoreRules(chunks.join("\n")));
  }

  public isIgnored(relativePath: string, isDirectory: boolean): boolean {
    const normalized = relativePath.replaceAll("\\", "/").replace(/^\.\//u, "");
    if (normalized.length === 0) return false;
    const segments = normalized.split("/");
    // Infrastructure is never captured, regardless of workspace rules.
    for (const segment of segments) {
      if (segment === ".git" || segment === ".chronos") return true;
    }

    const prefixes: string[] = [];
    for (let i = 1; i <= segments.length; i += 1) {
      prefixes.push(segments.slice(0, i).join("/"));
    }
    for (let i = 0; i < prefixes.length; i += 1) {
      const prefix = prefixes[i];
      if (prefix === undefined) continue;
      const prefixIsDirectory = i < prefixes.length - 1 || isDirectory;
      let ignored = false;
      for (const rule of this.rules) {
        if (matchesRule(rule, prefix, prefixIsDirectory)) ignored = !rule.negated;
      }
      // git cannot re-include a path whose parent directory is excluded.
      if (ignored) return true;
    }
    return false;
  }
}
