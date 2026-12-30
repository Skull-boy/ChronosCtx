import { createHash } from "node:crypto";
import type { Dirent, Stats } from "node:fs";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { deflateSync } from "node:zlib";
import { ChronosError } from "@chronos-ctx/shared-types";
import { gitEnvironment } from "./env.js";
import { IgnoreMatcher } from "./ignore.js";
import {
  acquireIndexLease,
  detectRepositoryObjectFormat,
  inspectIndexFile,
  removeIndexFile,
} from "./index-file.js";
import type { ObjectFormat } from "./probe.js";
import type { ShadowRepoLocation } from "./repo.js";
import { defaultGitRunner, type GitRunner, type GitRunOptions } from "./runner.js";

/**
 * Snapshot hot path (roadmap §2.2, §4.4.3, ADR-0026).
 *
 * The incremental path trusts a changed-path set from the watcher: it hashes
 * only those paths, writes content-addressed blobs, and rewrites only the
 * affected shard(s) of the canonical manifest. The manifest root is a small
 * fixed-size file of shard hashes, so an incremental checkpoint writes O(changed
 * shard + 256 hashes) bytes instead of rewriting the whole tree manifest. The
 * git tree is materialised later, on a branch commit/export/rewind, from that
 * manifest rather than by re-scanning the worktree. A full scan exists as
 * `reconcile` (background drift check) and `full` (`git add -A` fallback when
 * no watcher is available).
 */

export const SNAPSHOT_STORE_VERSION = 1;
export const MANIFEST_SHARDS = 256;
export const DEFAULT_SNAPSHOT_CAPS: Readonly<SnapshotCaps> = Object.freeze({
  maxFileBytes: 5 * 1024 * 1024,
  maxFiles: 50_000,
  maxTotalBytes: 2 * 1024 * 1024 * 1024,
});

export type ManifestMode = "100644" | "120000" | "160000";

export interface SnapshotCaps {
  maxFileBytes: number;
  maxFiles: number;
  maxTotalBytes: number;
}

export interface FileManifestEntry {
  path: string;
  size: number;
  mtimeMs: number;
  mode: ManifestMode;
  /** sha256 of the content (the content-addressed blob name). */
  hash: string;
  /** Git object id: blob oid for files/symlinks, commit oid for gitlinks. */
  gitOid: string;
}

type WireEntry = [string, number, number, ManifestMode, string, string];

export interface SnapshotStorePaths {
  root: string;
  blobsDir: string;
  shardsDir: string;
  manifestsDir: string;
  currentFile: string;
  skippedFile: string;
  indexMetaFile: string;
}

export function snapshotStorePaths(objectStoreDir: string): SnapshotStorePaths {
  return {
    root: objectStoreDir,
    blobsDir: join(objectStoreDir, "blobs"),
    shardsDir: join(objectStoreDir, "shards"),
    manifestsDir: join(objectStoreDir, "manifests"),
    currentFile: join(objectStoreDir, "manifests", "current.json"),
    skippedFile: join(objectStoreDir, "snapshot.skipped.json"),
    indexMetaFile: join(objectStoreDir, "shadow.index.meta.json"),
  };
}

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function gitBlobOid(content: Buffer, format: ObjectFormat): string {
  const header = Buffer.from(`blob ${content.length}\0`, "utf8");
  return createHash(format).update(header).update(content).digest("hex");
}

function comparePaths(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function shardIndexFor(path: string): number {
  // FNV-1a is deterministic across platforms and much cheaper than a crypto
  // hash per path during a reconciliation walk.
  let hash = 2166136261;
  for (let i = 0; i < path.length; i += 1) {
    hash ^= path.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) & (MANIFEST_SHARDS - 1);
}

function blobFile(paths: SnapshotStorePaths, hash: string): string {
  return join(paths.blobsDir, hash.slice(0, 2), hash.slice(2));
}

function shardFile(paths: SnapshotStorePaths, hash: string): string {
  return join(paths.shardsDir, `${hash}.json`);
}

function manifestFile(paths: SnapshotStorePaths, snapshotId: string): string {
  return join(paths.manifestsDir, `${snapshotId}.json`);
}

let tempCounter = 0;

function atomicTemp(file: string): string {
  tempCounter += 1;
  return `${file}.tmp-${process.pid}-${tempCounter}`;
}

function writeAtomic(file: string, data: string | Buffer, mode?: number): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temp = atomicTemp(file);
  if (mode === undefined) writeFileSync(temp, data);
  else writeFileSync(temp, data, { mode });
  renameSync(temp, file);
}

function writeIfAbsent(file: string, data: string | Buffer): boolean {
  if (existsSync(file)) return false;
  writeAtomic(file, data);
  return true;
}

function encodeShard(entries: ReadonlyMap<string, FileManifestEntry>): string {
  const wire: WireEntry[] = [...entries.values()]
    .sort((a, b) => comparePaths(a.path, b.path))
    .map((entry) => [entry.path, entry.size, entry.mtimeMs, entry.mode, entry.hash, entry.gitOid]);
  return JSON.stringify(wire);
}

function decodeShard(text: string): Map<string, FileManifestEntry> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ChronosError("INTERNAL", "snapshot manifest shard is not valid JSON");
  }
  if (!Array.isArray(parsed)) {
    throw new ChronosError("INTERNAL", "snapshot manifest shard is not an array");
  }
  const entries = new Map<string, FileManifestEntry>();
  for (const raw of parsed) {
    if (!Array.isArray(raw) || raw.length !== 6) {
      throw new ChronosError("INTERNAL", "snapshot manifest shard entry is malformed");
    }
    const [path, size, mtimeMs, mode, hash, gitOid] = raw as [
      unknown,
      unknown,
      unknown,
      unknown,
      unknown,
      unknown,
    ];
    if (
      typeof path !== "string" ||
      typeof size !== "number" ||
      typeof mtimeMs !== "number" ||
      (mode !== "100644" && mode !== "120000" && mode !== "160000") ||
      typeof hash !== "string" ||
      typeof gitOid !== "string"
    ) {
      throw new ChronosError("INTERNAL", "snapshot manifest shard entry has invalid fields");
    }
    entries.set(path, { path, size, mtimeMs, mode, hash, gitOid });
  }
  return entries;
}

const EMPTY_SHARD_TEXT = "[]";
export const EMPTY_SHARD_HASH = sha256(EMPTY_SHARD_TEXT);
const EMPTY_MAP: ReadonlyMap<string, FileManifestEntry> = new Map();

export class FileManifest {
  public readonly snapshotId: string;
  public readonly shards: readonly ReadonlyMap<string, FileManifestEntry>[];
  public readonly shardHashes: readonly string[];
  public readonly count: number;
  public readonly totalBytes: number;

  public constructor(input: {
    snapshotId: string;
    shards: readonly ReadonlyMap<string, FileManifestEntry>[];
    shardHashes: readonly string[];
    count: number;
    totalBytes: number;
  }) {
    this.snapshotId = input.snapshotId;
    this.shards = input.shards;
    this.shardHashes = input.shardHashes;
    this.count = input.count;
    this.totalBytes = input.totalBytes;
  }

  public get(path: string): FileManifestEntry | undefined {
    const shard = this.shards[shardIndexFor(path)];
    return shard?.get(path);
  }

  public *entries(): Generator<FileManifestEntry> {
    for (const shard of this.shards) {
      for (const entry of shard.values()) yield entry;
    }
  }

  public sortedEntries(): FileManifestEntry[] {
    return [...this.entries()].sort((a, b) => comparePaths(a.path, b.path));
  }

  public paths(): string[] {
    return this.sortedEntries().map((entry) => entry.path);
  }
}

interface ManifestRoot {
  v: number;
  count: number;
  bytes: number;
  shards: string[];
}

export function loadManifest(paths: SnapshotStorePaths, snapshotId: string): FileManifest {
  if (!/^[0-9a-f]{64}$/u.test(snapshotId)) {
    throw new ChronosError("INVALID_REQUEST", `invalid snapshot id "${snapshotId}"`);
  }
  const file = manifestFile(paths, snapshotId);
  let rootText: string;
  try {
    rootText = readFileSync(file, "utf8");
  } catch (error) {
    throw new ChronosError(
      "INTERNAL",
      `snapshot manifest ${snapshotId} is unreadable: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (sha256(rootText) !== snapshotId) {
    throw new ChronosError("INTERNAL", `snapshot manifest ${snapshotId} failed its checksum`);
  }
  let root: ManifestRoot;
  try {
    root = JSON.parse(rootText) as ManifestRoot;
  } catch {
    throw new ChronosError("INTERNAL", `snapshot manifest ${snapshotId} is not valid JSON`);
  }
  if (
    root.v !== SNAPSHOT_STORE_VERSION ||
    typeof root.count !== "number" ||
    typeof root.bytes !== "number" ||
    !Array.isArray(root.shards) ||
    root.shards.length !== MANIFEST_SHARDS
  ) {
    throw new ChronosError("INTERNAL", `snapshot manifest ${snapshotId} has an invalid header`);
  }
  const shards: ReadonlyMap<string, FileManifestEntry>[] = [];
  let count = 0;
  let totalBytes = 0;
  for (const shardHash of root.shards) {
    if (typeof shardHash !== "string" || !/^[0-9a-f]{64}$/u.test(shardHash)) {
      throw new ChronosError("INTERNAL", `snapshot manifest ${snapshotId} has an invalid shard id`);
    }
    let map: Map<string, FileManifestEntry>;
    if (shardHash === EMPTY_SHARD_HASH) {
      map = new Map();
    } else {
      let text: string;
      try {
        text = readFileSync(shardFile(paths, shardHash), "utf8");
      } catch (error) {
        throw new ChronosError(
          "INTERNAL",
          `snapshot shard ${shardHash} is unreadable: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      if (sha256(text) !== shardHash) {
        throw new ChronosError("INTERNAL", `snapshot shard ${shardHash} failed its checksum`);
      }
      map = decodeShard(text);
    }
    for (const entry of map.values()) {
      count += 1;
      totalBytes += entry.size;
    }
    shards.push(map);
  }
  while (shards.length < MANIFEST_SHARDS) shards.push(new Map());
  if (count !== root.count || totalBytes !== root.bytes) {
    throw new ChronosError(
      "INTERNAL",
      `snapshot manifest ${snapshotId} totals do not match its shards`,
    );
  }
  return new FileManifest({
    snapshotId,
    shards,
    shardHashes: root.shards,
    count: root.count,
    totalBytes: root.bytes,
  });
}

export function loadCurrentManifest(paths: SnapshotStorePaths): FileManifest | null {
  let snapshotId: string;
  try {
    snapshotId = readFileSync(paths.currentFile, "utf8").trim();
  } catch {
    return null;
  }
  if (snapshotId.length === 0) return null;
  return loadManifest(paths, snapshotId);
}

function finalizeManifest(input: {
  paths: SnapshotStorePaths;
  shards: readonly ReadonlyMap<string, FileManifestEntry>[];
  shardHashes: readonly string[];
  count: number;
  totalBytes: number;
  previousSnapshotId: string | null;
  bytesWritten: number;
}): { manifest: FileManifest; bytes_written: number } {
  const rootText = JSON.stringify({
    v: SNAPSHOT_STORE_VERSION,
    count: input.count,
    bytes: input.totalBytes,
    shards: input.shardHashes,
  });
  const snapshotId = sha256(rootText);
  let bytesWritten = input.bytesWritten;
  if (
    snapshotId !== input.previousSnapshotId ||
    !existsSync(manifestFile(input.paths, snapshotId))
  ) {
    if (writeIfAbsent(manifestFile(input.paths, snapshotId), rootText)) {
      bytesWritten += Buffer.byteLength(rootText);
    }
  }
  let current = "";
  try {
    current = readFileSync(input.paths.currentFile, "utf8").trim();
  } catch {
    current = "";
  }
  if (current !== snapshotId) {
    writeAtomic(input.paths.currentFile, `${snapshotId}\n`);
    bytesWritten += snapshotId.length + 1;
  }
  return {
    manifest: new FileManifest({
      snapshotId,
      shards: input.shards,
      shardHashes: input.shardHashes,
      count: input.count,
      totalBytes: input.totalBytes,
    }),
    bytes_written: bytesWritten,
  };
}

export type SkippedReason =
  | "max_file_bytes"
  | "max_files"
  | "max_total_bytes"
  | "unreadable"
  | "special_file"
  | "submodule_unavailable";

export interface SkippedFile {
  path: string;
  reason: SkippedReason;
  size?: number;
}

export interface SnapshotWarning {
  code: "CHECKPOINT_PARTIAL" | "mode_drift";
  message: string;
  paths: string[];
}

export interface SubmoduleRecord {
  path: string;
  commit: string;
}

export interface SnapshotCaptureResult {
  manifest: FileManifest;
  snapshot_id: string;
  mode: SnapshotMode;
  added: string[];
  modified: string[];
  deleted: string[];
  skipped_files: SkippedFile[];
  symlink_skipped: string[];
  submodules: SubmoduleRecord[];
  partial: boolean;
  warnings: SnapshotWarning[];
  hashed: number;
  reused: number;
  bytes_hashed: number;
  blobs_written: number;
  scanned: number;
  shards_written: number;
  manifest_bytes_written: number;
  drift: { changed: boolean; paths: string[] };
  duration_ms: { manifest: number };
}

export type SnapshotMode = "incremental" | "reconcile" | "full";

export interface CaptureOptions {
  mode: SnapshotMode;
  changedPaths?: readonly string[];
  throwOnDrift?: boolean;
}

export interface GitMaterialization {
  mode: "manifest" | "full";
  branch: string;
  ref: string;
  tree_hash: string;
  commit_hash: string;
  parent_commit_hash: string | null;
  entries: number;
  index_rebuilt: boolean;
  rebuild_reason: string | null;
  index_entries_updated: number;
  git_objects_written: number;
}

export interface CheckpointSnapshotResult {
  manifest: FileManifest;
  capture: SnapshotCaptureResult;
  git: GitMaterialization;
}

export interface MaterializeOptions {
  branch: string;
  message: string;
  createdAt: number;
  parentCommitHash?: string | null;
  mode?: "manifest" | "full";
  leaseTimeoutMs?: number;
}

export interface CheckpointSnapshotOptions extends MaterializeOptions {
  captureMode?: SnapshotMode;
  changedPaths?: readonly string[];
  throwOnDrift?: boolean;
}

export interface WorkspaceSnapshotterOptions {
  location: ShadowRepoLocation;
  caps?: Partial<SnapshotCaps>;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  runGit?: GitRunner;
  /** Set false where the platform cannot represent symlinks; links are then omitted + reported. */
  symlinks?: boolean;
}

function normalizeRelativePath(raw: string): string {
  const replaced = raw.replaceAll("\\", "/");
  if (replaced.length === 0 || replaced === ".") {
    throw new ChronosError("PATH_INVALID", "snapshot path cannot be empty");
  }
  if (replaced.includes("\0")) {
    throw new ChronosError("PATH_INVALID", "snapshot path cannot contain NUL");
  }
  if (replaced.startsWith("/") || /^[A-Za-z]:\//u.test(replaced)) {
    throw new ChronosError("PATH_INVALID", `snapshot path must be relative: ${raw}`);
  }
  const segments = replaced.split("/");
  if (segments.some((segment) => segment === ".." || segment.length === 0)) {
    throw new ChronosError("PATH_INVALID", `snapshot path escapes the workspace: ${raw}`);
  }
  return segments.filter((segment) => segment !== ".").join("/");
}

function makeSkipped(path: string, reason: SkippedReason, size?: number): SkippedFile {
  return size === undefined ? { path, reason } : { path, reason, size };
}

function makeWarnings(
  skipped: readonly SkippedFile[],
  symlinkSkipped: readonly string[],
): SnapshotWarning[] {
  const warnings: SnapshotWarning[] = [];
  const partialPaths = skipped.map((entry) => entry.path);
  if (partialPaths.length > 0) {
    warnings.push({
      code: "CHECKPOINT_PARTIAL",
      message: `${partialPaths.length} file(s) were skipped by snapshot caps or were unreadable`,
      paths: partialPaths,
    });
  }
  if (symlinkSkipped.length > 0) {
    warnings.push({
      code: "mode_drift",
      message: "symlinks are not supported on this filesystem and were omitted from the tree",
      paths: [...symlinkSkipped],
    });
  }
  return warnings;
}

function entriesEqual(a: FileManifestEntry, b: FileManifestEntry): boolean {
  return (
    a.path === b.path &&
    a.size === b.size &&
    a.mtimeMs === b.mtimeMs &&
    a.mode === b.mode &&
    a.hash === b.hash &&
    a.gitOid === b.gitOid
  );
}

const SKIPPED_REASONS: ReadonlySet<string> = new Set<SkippedReason>([
  "max_file_bytes",
  "max_files",
  "max_total_bytes",
  "unreadable",
  "special_file",
  "submodule_unavailable",
]);

interface PersistedSkipped {
  version: number;
  snapshot_id: string;
  skipped_files: SkippedFile[];
  symlink_skipped: string[];
}

function loadSkippedState(
  paths: SnapshotStorePaths,
  snapshotId: string,
): { skipped: Map<string, SkippedFile>; symlinkSkipped: Set<string> } {
  const skipped = new Map<string, SkippedFile>();
  const symlinkSkipped = new Set<string>();
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(paths.skippedFile, "utf8"));
  } catch {
    return { skipped, symlinkSkipped };
  }
  if (typeof parsed !== "object" || parsed === null) return { skipped, symlinkSkipped };
  const record = parsed as Partial<PersistedSkipped>;
  if (record.version !== 1 || record.snapshot_id !== snapshotId) {
    return { skipped, symlinkSkipped };
  }
  if (Array.isArray(record.skipped_files)) {
    for (const raw of record.skipped_files) {
      if (typeof raw !== "object" || raw === null) continue;
      const item = raw as { path?: unknown; reason?: unknown; size?: unknown };
      if (typeof item.path !== "string" || typeof item.reason !== "string") continue;
      if (!SKIPPED_REASONS.has(item.reason)) continue;
      const reason = item.reason as SkippedReason;
      skipped.set(
        item.path,
        typeof item.size === "number"
          ? makeSkipped(item.path, reason, item.size)
          : makeSkipped(item.path, reason),
      );
    }
  }
  if (Array.isArray(record.symlink_skipped)) {
    for (const raw of record.symlink_skipped) {
      if (typeof raw === "string") symlinkSkipped.add(raw);
    }
  }
  return { skipped, symlinkSkipped };
}

function saveSkippedState(
  paths: SnapshotStorePaths,
  snapshotId: string,
  skipped: ReadonlyMap<string, SkippedFile>,
  symlinkSkipped: ReadonlySet<string>,
): void {
  if (skipped.size === 0 && symlinkSkipped.size === 0) {
    rmSync(paths.skippedFile, { force: true });
    return;
  }
  const payload: PersistedSkipped = {
    version: 1,
    snapshot_id: snapshotId,
    skipped_files: [...skipped.values()].sort((a, b) => comparePaths(a.path, b.path)),
    symlink_skipped: [...symlinkSkipped].sort(),
  };
  const text = JSON.stringify(payload);
  let existing = "";
  try {
    existing = readFileSync(paths.skippedFile, "utf8");
  } catch {
    existing = "";
  }
  if (existing !== text) writeAtomic(paths.skippedFile, text);
}

interface WorkspaceDescriptor {
  path: string;
  abs: string;
  stats: Stats;
  kind: "file" | "symlink" | "gitlink" | "special";
  commit?: string;
  skipReason?: SkippedReason;
}

interface CaptureState {
  base: FileManifest | null;
  baseHashes: string[];
  working: Map<number, Map<string, FileManifestEntry>>;
  count: number;
  totalBytes: number;
  added: Set<string>;
  modified: Set<string>;
  deleted: Set<string>;
  skipped: Map<string, SkippedFile>;
  symlinkSkipped: Set<string>;
  hashed: number;
  reused: number;
  bytesHashed: number;
  blobsWritten: number;
  scanned: number;
}

function stateEntry(state: CaptureState, path: string): FileManifestEntry | undefined {
  const index = shardIndexFor(path);
  const working = state.working.get(index);
  if (working !== undefined) return working.get(path);
  return state.base?.shards[index]?.get(path);
}

function ensureMutableShard(state: CaptureState, index: number): Map<string, FileManifestEntry> {
  const existing = state.working.get(index);
  if (existing !== undefined) return existing;
  const baseShard = state.base?.shards[index] ?? EMPTY_MAP;
  const clone = new Map<string, FileManifestEntry>(baseShard);
  state.working.set(index, clone);
  return clone;
}

function classifySet(state: CaptureState, path: string): void {
  const original = state.base?.get(path);
  if (original === undefined) {
    state.added.add(path);
    state.modified.delete(path);
    state.deleted.delete(path);
  } else {
    state.modified.add(path);
    state.deleted.delete(path);
    state.added.delete(path);
  }
}

function classifyDelete(state: CaptureState, path: string): void {
  const original = state.base?.get(path);
  if (original !== undefined) {
    state.deleted.add(path);
    state.modified.delete(path);
    state.added.delete(path);
  } else {
    state.added.delete(path);
    state.modified.delete(path);
  }
}

function setStateEntry(state: CaptureState, entry: FileManifestEntry): boolean {
  const old = stateEntry(state, entry.path);
  if (old !== undefined && entriesEqual(old, entry)) return false;
  const index = shardIndexFor(entry.path);
  const shard = ensureMutableShard(state, index);
  shard.set(entry.path, entry);
  if (old === undefined) state.count += 1;
  state.totalBytes += entry.size - (old?.size ?? 0);
  classifySet(state, entry.path);
  return true;
}

function removeStateEntry(state: CaptureState, path: string): boolean {
  const old = stateEntry(state, path);
  if (old === undefined) return false;
  const index = shardIndexFor(path);
  const shard = ensureMutableShard(state, index);
  shard.delete(path);
  state.count -= 1;
  state.totalBytes -= old.size;
  classifyDelete(state, path);
  return true;
}

function clearAnnotations(state: CaptureState, path: string): void {
  state.skipped.delete(path);
  state.symlinkSkipped.delete(path);
}

function clearAnnotationsUnder(state: CaptureState, prefix: string): void {
  const slashPrefix = `${prefix}/`;
  for (const path of [...state.skipped.keys()]) {
    if (path === prefix || path.startsWith(slashPrefix)) state.skipped.delete(path);
  }
  for (const path of [...state.symlinkSkipped]) {
    if (path === prefix || path.startsWith(slashPrefix)) state.symlinkSkipped.delete(path);
  }
}

function collectEntriesUnder(state: CaptureState, prefix: string, includeSelf: boolean): string[] {
  const slashPrefix = `${prefix}/`;
  const matches: string[] = [];
  const scan = (map: ReadonlyMap<string, FileManifestEntry>): void => {
    for (const path of map.keys()) {
      if ((includeSelf && path === prefix) || path.startsWith(slashPrefix)) matches.push(path);
    }
  };
  if (state.base !== null) {
    for (let index = 0; index < MANIFEST_SHARDS; index += 1) {
      if (state.working.has(index)) continue;
      const shard = state.base.shards[index];
      if (shard !== undefined) scan(shard);
    }
  }
  for (const shard of state.working.values()) scan(shard);
  return matches;
}

function removeTreeEntries(state: CaptureState, prefix: string): void {
  for (const path of collectEntriesUnder(state, prefix, true)) removeStateEntry(state, path);
  clearAnnotationsUnder(state, prefix);
}

/**
 * A path can only have descendants when the manifest currently has no file at
 * that path; valid manifests never contain both `a` and `a/b`. The scan is only
 * paid on new/type-changed paths, never on the ordinary edit hot path.
 */
function removeDescendants(state: CaptureState, path: string): void {
  const matches = collectEntriesUnder(state, path, false);
  for (const descendant of matches) removeStateEntry(state, descendant);
  if (matches.length > 0) {
    const slashPrefix = `${path}/`;
    for (const skippedPath of [...state.skipped.keys()]) {
      if (skippedPath.startsWith(slashPrefix)) state.skipped.delete(skippedPath);
    }
    for (const symlinkPath of [...state.symlinkSkipped]) {
      if (symlinkPath.startsWith(slashPrefix)) state.symlinkSkipped.delete(symlinkPath);
    }
  }
}

function removeAncestorEntries(state: CaptureState, path: string): void {
  let slash = path.indexOf("/");
  while (slash !== -1) {
    const ancestor = path.slice(0, slash);
    if (stateEntry(state, ancestor) !== undefined) {
      removeStateEntry(state, ancestor);
      clearAnnotations(state, ancestor);
    }
    slash = path.indexOf("/", slash + 1);
  }
}

function recordSkipped(
  state: CaptureState,
  path: string,
  reason: SkippedReason | "symlink_unsupported",
  size?: number,
): void {
  removeStateEntry(state, path);
  if (reason === "symlink_unsupported") {
    state.skipped.delete(path);
    state.symlinkSkipped.add(path);
    return;
  }
  state.symlinkSkipped.delete(path);
  state.skipped.set(path, makeSkipped(path, reason, size));
}

function removeDirectorySkippedNotSeen(
  state: CaptureState,
  prefix: string,
  seen: ReadonlySet<string>,
): void {
  const slashPrefix = `${prefix}/`;
  for (const path of [...state.skipped.keys()]) {
    if ((path === prefix || path.startsWith(slashPrefix)) && !seen.has(path)) {
      state.skipped.delete(path);
    }
  }
  for (const path of [...state.symlinkSkipped]) {
    if ((path === prefix || path.startsWith(slashPrefix)) && !seen.has(path)) {
      state.symlinkSkipped.delete(path);
    }
  }
}

function validateOid(oid: string, format: ObjectFormat): boolean {
  const length = format === "sha256" ? 64 : 40;
  return oid.length === length && /^[0-9a-f]+$/u.test(oid);
}

export function validateBranchName(branch: string): string {
  if (branch.length === 0 || branch.length > 200) {
    throw new ChronosError("INVALID_REQUEST", `invalid branch name "${branch}"`);
  }
  if (!/^[A-Za-z0-9._/-]+$/u.test(branch) || branch.startsWith("-")) {
    throw new ChronosError("INVALID_REQUEST", `invalid branch name "${branch}"`);
  }
  if (
    branch.startsWith("/") ||
    branch.endsWith("/") ||
    branch.includes("//") ||
    branch.includes("..")
  ) {
    throw new ChronosError("INVALID_REQUEST", `invalid branch name "${branch}"`);
  }
  const components = branch.split("/");
  for (const component of components) {
    if (
      component.length === 0 ||
      component === "." ||
      component === ".." ||
      component.startsWith(".") ||
      component.endsWith(".") ||
      component.endsWith(".lock")
    ) {
      throw new ChronosError("INVALID_REQUEST", `invalid branch name "${branch}"`);
    }
  }
  return branch;
}

interface IndexMeta {
  version: number;
  snapshot_id: string;
  entry_count: number;
  object_format: ObjectFormat;
}

function runGitChecked(
  runGit: GitRunner,
  args: string[],
  env: NodeJS.ProcessEnv,
  label: string,
  options: { cwd?: string; input?: string } = {},
): string {
  const runOptions: GitRunOptions = {
    env,
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    ...(options.input === undefined ? {} : { input: options.input }),
  };
  const result = runGit(args, runOptions);
  if (result.error !== null || result.status !== 0) {
    throw new ChronosError(
      "INTERNAL",
      `${label} failed: ${result.error ?? (result.stderr.trim() || `exit ${result.status}`)}`,
      { details: { exit_code: result.status, stderr: result.stderr.trim() } },
    );
  }
  return result.stdout;
}

export class WorkspaceSnapshotter {
  private readonly location: ShadowRepoLocation;
  private readonly caps: SnapshotCaps;
  private readonly env: NodeJS.ProcessEnv | undefined;
  private readonly platform: NodeJS.Platform;
  private readonly runGit: GitRunner;
  private readonly symlinksSupported: boolean;
  private readonly paths: SnapshotStorePaths;
  private readonly workspace: string;
  private manifest: FileManifest | null | undefined = undefined;
  private ignore: IgnoreMatcher;
  private readonly format: ObjectFormat;

  public constructor(options: WorkspaceSnapshotterOptions) {
    this.location = options.location;
    this.caps = { ...DEFAULT_SNAPSHOT_CAPS, ...options.caps };
    this.env = options.env;
    this.platform = options.platform ?? process.platform;
    this.runGit = options.runGit ?? defaultGitRunner;
    this.symlinksSupported = options.symlinks ?? true;
    this.paths = snapshotStorePaths(options.location.object_store_dir);
    this.workspace = options.location.workspace;
    this.ignore = IgnoreMatcher.fromWorkspace(this.workspace);
    this.format = detectRepositoryObjectFormat(options.location.git_dir);
  }

  public get storePaths(): SnapshotStorePaths {
    return this.paths;
  }

  public get objectFormat(): ObjectFormat {
    return this.format;
  }

  public reloadIgnores(): void {
    this.ignore = IgnoreMatcher.fromWorkspace(this.workspace);
  }

  /** Drop the cached current manifest (for example after another process wrote one). */
  public refresh(): void {
    this.manifest = undefined;
  }

  public currentManifest(): FileManifest | null {
    if (this.manifest === undefined) {
      try {
        this.manifest = loadCurrentManifest(this.paths);
      } catch {
        this.manifest = null;
      }
    }
    return this.manifest;
  }

  private absPath(relative: string): string {
    return join(this.workspace, ...relative.split("/"));
  }

  private writeBlob(hash: string, content: Buffer): boolean {
    const file = blobFile(this.paths, hash);
    if (existsSync(file)) return false;
    writeAtomic(file, content);
    return true;
  }

  private hasGitMarker(abs: string): boolean {
    try {
      lstatSync(join(abs, ".git"));
      return true;
    } catch {
      return false;
    }
  }

  private readRef(gitDir: string, ref: string): string | null {
    try {
      const value = readFileSync(join(gitDir, ...ref.split("/")), "utf8").trim();
      if (value.length > 0) return value;
    } catch {
      // Fall through to packed-refs.
    }
    let packed: string;
    try {
      packed = readFileSync(join(gitDir, "packed-refs"), "utf8");
    } catch {
      return null;
    }
    for (const line of packed.split(/\r?\n/u)) {
      const trimmed = line.trim();
      if (trimmed.length === 0 || trimmed.startsWith("#") || trimmed.startsWith("^")) continue;
      const space = trimmed.indexOf(" ");
      if (space === -1) continue;
      if (trimmed.slice(space + 1) === ref) return trimmed.slice(0, space);
    }
    return null;
  }

  private resolveGitlinkCommit(abs: string): string | null {
    try {
      const marker = join(abs, ".git");
      const markerStats = lstatSync(marker);
      let gitDir: string;
      if (markerStats.isDirectory()) {
        gitDir = marker;
      } else {
        const text = readFileSync(marker, "utf8").trim();
        if (!text.startsWith("gitdir:")) return null;
        gitDir = resolve(abs, text.slice("gitdir:".length).trim());
      }
      const head = readFileSync(join(gitDir, "HEAD"), "utf8").trim();
      let oid: string | null;
      if (head.startsWith("ref:")) {
        const ref = head.slice("ref:".length).trim();
        oid = this.readRef(gitDir, ref);
        if (oid === null) {
          // HEAD may point at an unborn branch; no commit to record.
          return null;
        }
      } else {
        oid = head;
      }
      const normalized = oid.toLowerCase();
      return validateOid(normalized, this.format) ? normalized : null;
    } catch {
      return null;
    }
  }

  private descriptorFromStats(path: string, abs: string, stats: Stats): WorkspaceDescriptor {
    if (stats.isSymbolicLink()) return { path, abs, stats, kind: "symlink" };
    if (stats.isFile()) return { path, abs, stats, kind: "file" };
    if (stats.isDirectory()) {
      if (this.hasGitMarker(abs)) {
        const commit = this.resolveGitlinkCommit(abs);
        if (commit === null) {
          return {
            path,
            abs,
            stats,
            kind: "gitlink",
            skipReason: "submodule_unavailable",
          };
        }
        return { path, abs, stats, kind: "gitlink", commit };
      }
      return { path, abs, stats, kind: "special" };
    }
    return { path, abs, stats, kind: "special" };
  }

  private applyDescriptor(state: CaptureState, descriptor: WorkspaceDescriptor): void {
    const { path, abs, stats } = descriptor;
    state.scanned += 1;
    if (stateEntry(state, path) === undefined) removeDescendants(state, path);
    if (descriptor.skipReason !== undefined) {
      recordSkipped(state, path, descriptor.skipReason, stats.size);
      return;
    }
    if (descriptor.kind === "special") {
      recordSkipped(state, path, "special_file", stats.size);
      return;
    }
    if (descriptor.kind === "symlink" && !this.symlinksSupported) {
      recordSkipped(state, path, "symlink_unsupported");
      return;
    }
    removeAncestorEntries(state, path);
    const old = stateEntry(state, path);

    if (
      descriptor.kind === "file" &&
      old !== undefined &&
      old.mode === "100644" &&
      old.size === stats.size &&
      old.mtimeMs === stats.mtimeMs &&
      old.size <= this.caps.maxFileBytes
    ) {
      clearAnnotations(state, path);
      state.reused += 1;
      return;
    }
    if (
      descriptor.kind === "gitlink" &&
      descriptor.commit !== undefined &&
      old !== undefined &&
      old.mode === "160000" &&
      old.gitOid === descriptor.commit &&
      old.mtimeMs === stats.mtimeMs
    ) {
      clearAnnotations(state, path);
      state.reused += 1;
      return;
    }

    if (descriptor.kind === "file") {
      if (old === undefined && state.count >= this.caps.maxFiles) {
        recordSkipped(state, path, "max_files", stats.size);
        return;
      }
      if (stats.size > this.caps.maxFileBytes) {
        recordSkipped(state, path, "max_file_bytes", stats.size);
        return;
      }
      const projected = state.totalBytes - (old?.size ?? 0) + stats.size;
      if (projected > this.caps.maxTotalBytes) {
        recordSkipped(state, path, "max_total_bytes", stats.size);
        return;
      }
      let content: Buffer;
      try {
        content = readFileSync(abs);
      } catch {
        recordSkipped(state, path, "unreadable", stats.size);
        return;
      }
      const size = content.length;
      if (size > this.caps.maxFileBytes) {
        recordSkipped(state, path, "max_file_bytes", size);
        return;
      }
      const projectedActual = state.totalBytes - (old?.size ?? 0) + size;
      if (projectedActual > this.caps.maxTotalBytes) {
        recordSkipped(state, path, "max_total_bytes", size);
        return;
      }
      const hash = sha256(content);
      const gitOid = gitBlobOid(content, this.format);
      const wrote = this.writeBlob(hash, content);
      state.hashed += 1;
      state.bytesHashed += size;
      if (wrote) state.blobsWritten += 1;
      const entry: FileManifestEntry = {
        path,
        size,
        mtimeMs: stats.mtimeMs,
        mode: "100644",
        hash,
        gitOid,
      };
      setStateEntry(state, entry);
      clearAnnotations(state, path);
      return;
    }

    if (descriptor.kind === "symlink") {
      if (old === undefined && state.count >= this.caps.maxFiles) {
        recordSkipped(state, path, "max_files");
        return;
      }
      let target: Buffer;
      try {
        target = readlinkSync(abs, { encoding: "buffer" });
      } catch {
        recordSkipped(state, path, "symlink_unsupported");
        return;
      }
      const size = target.length;
      if (size > this.caps.maxFileBytes) {
        recordSkipped(state, path, "max_file_bytes", size);
        return;
      }
      const projected = state.totalBytes - (old?.size ?? 0) + size;
      if (projected > this.caps.maxTotalBytes) {
        recordSkipped(state, path, "max_total_bytes", size);
        return;
      }
      const hash = sha256(target);
      const gitOid = gitBlobOid(target, this.format);
      const wrote = this.writeBlob(hash, target);
      state.hashed += 1;
      state.bytesHashed += size;
      if (wrote) state.blobsWritten += 1;
      const entry: FileManifestEntry = {
        path,
        size,
        mtimeMs: stats.mtimeMs,
        mode: "120000",
        hash,
        gitOid,
      };
      setStateEntry(state, entry);
      clearAnnotations(state, path);
      return;
    }

    if (old === undefined && state.count >= this.caps.maxFiles) {
      recordSkipped(state, path, "max_files");
      return;
    }
    const commit = descriptor.commit;
    if (commit === undefined) {
      recordSkipped(state, path, "submodule_unavailable");
      return;
    }
    const entry: FileManifestEntry = {
      path,
      size: 0,
      mtimeMs: stats.mtimeMs,
      mode: "160000",
      hash: sha256(`gitlink:${commit}`),
      gitOid: commit,
    };
    setStateEntry(state, entry);
    clearAnnotations(state, path);
  }

  private walkDirectory(
    state: CaptureState,
    dirAbs: string,
    relBase: string,
    seen: Set<string>,
  ): void {
    let entries: Dirent[];
    try {
      entries = readdirSync(dirAbs, { withFileTypes: true });
    } catch {
      if (relBase.length === 0) {
        throw new ChronosError("INTERNAL", `cannot read workspace ${this.workspace}`);
      }
      removeTreeEntries(state, relBase);
      state.skipped.set(relBase, makeSkipped(relBase, "unreadable"));
      seen.add(relBase);
      return;
    }
    entries.sort((a, b) => comparePaths(a.name, b.name));
    for (const entry of entries) {
      if (entry.name === ".git" || entry.name === ".chronos") continue;
      const rel = relBase.length === 0 ? entry.name : `${relBase}/${entry.name}`;
      const abs = join(dirAbs, entry.name);
      let stats: Stats;
      try {
        stats = lstatSync(abs);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT") continue;
        seen.add(rel);
        recordSkipped(state, rel, "unreadable");
        continue;
      }
      if (stats.isDirectory()) {
        if (this.ignore.isIgnored(rel, true)) continue;
        if (this.hasGitMarker(abs)) {
          seen.add(rel);
          this.applyDescriptor(state, this.descriptorFromStats(rel, abs, stats));
          continue;
        }
        this.walkDirectory(state, abs, rel, seen);
        continue;
      }
      if (this.ignore.isIgnored(rel, false)) continue;
      seen.add(rel);
      this.applyDescriptor(state, this.descriptorFromStats(rel, abs, stats));
    }
  }

  private applyChangedPath(state: CaptureState, rawPath: string): void {
    const rel = normalizeRelativePath(rawPath);
    const segments = rel.split("/");
    if (segments.includes(".git") || segments.includes(".chronos")) {
      removeTreeEntries(state, rel);
      return;
    }
    const abs = this.absPath(rel);
    let stats: Stats;
    try {
      stats = lstatSync(abs);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        removeTreeEntries(state, rel);
        return;
      }
      recordSkipped(state, rel, "unreadable");
      return;
    }
    if (stats.isDirectory()) {
      if (this.ignore.isIgnored(rel, true)) {
        removeTreeEntries(state, rel);
        return;
      }
      if (this.hasGitMarker(abs)) {
        this.applyDescriptor(state, this.descriptorFromStats(rel, abs, stats));
        return;
      }
      removeStateEntry(state, rel);
      clearAnnotations(state, rel);
      const seen = new Set<string>();
      this.walkDirectory(state, abs, rel, seen);
      removeDirectorySkippedNotSeen(state, rel, seen);
      // Any tracked entry under the directory that no longer exists is deleted.
      const slashPrefix = `${rel}/`;
      const stale: string[] = [];
      const scan = (map: ReadonlyMap<string, FileManifestEntry>): void => {
        for (const path of map.keys()) {
          if (path.startsWith(slashPrefix) && !seen.has(path)) stale.push(path);
        }
      };
      if (state.base !== null) {
        for (let index = 0; index < MANIFEST_SHARDS; index += 1) {
          if (state.working.has(index)) continue;
          const shard = state.base.shards[index];
          if (shard !== undefined) scan(shard);
        }
      }
      for (const shard of state.working.values()) scan(shard);
      for (const path of stale) {
        removeStateEntry(state, path);
        clearAnnotations(state, path);
      }
      return;
    }
    if (this.ignore.isIgnored(rel, false)) {
      removeTreeEntries(state, rel);
      return;
    }
    this.applyDescriptor(state, this.descriptorFromStats(rel, abs, stats));
  }

  private loadManifestForCapture(): FileManifest | null {
    if (this.manifest === undefined) {
      try {
        this.manifest = loadCurrentManifest(this.paths);
      } catch {
        this.manifest = null;
      }
    }
    return this.manifest;
  }

  /**
   * Caps are normally enforced as files are walked, but a later snapshotter
   * may have a lower maxFiles/maxTotalBytes than the manifest it loads. Only
   * when the aggregate is actually over budget do we scan and trim, keeping
   * the lexicographically first entries so the result is deterministic.
   */
  private enforceAggregateCaps(state: CaptureState): void {
    if (state.count <= this.caps.maxFiles && state.totalBytes <= this.caps.maxTotalBytes) return;
    const entries: FileManifestEntry[] = [];
    if (state.base !== null) {
      for (let index = 0; index < MANIFEST_SHARDS; index += 1) {
        if (state.working.has(index)) continue;
        const shard = state.base.shards[index];
        if (shard !== undefined) entries.push(...shard.values());
      }
    }
    for (const shard of state.working.values()) entries.push(...shard.values());
    entries.sort((a, b) => comparePaths(a.path, b.path));
    let kept = 0;
    let bytes = 0;
    for (const entry of entries) {
      if (entry.size > this.caps.maxFileBytes) {
        recordSkipped(state, entry.path, "max_file_bytes", entry.size);
        continue;
      }
      if (kept >= this.caps.maxFiles) {
        recordSkipped(state, entry.path, "max_files", entry.size);
        continue;
      }
      if (bytes + entry.size > this.caps.maxTotalBytes) {
        recordSkipped(state, entry.path, "max_total_bytes", entry.size);
        continue;
      }
      kept += 1;
      bytes += entry.size;
    }
  }

  private createState(previous: FileManifest | null, loadSidecar: boolean): CaptureState {
    const baseHashes =
      previous === null
        ? Array.from({ length: MANIFEST_SHARDS }, () => EMPTY_SHARD_HASH)
        : [...previous.shardHashes];
    const state: CaptureState = {
      base: previous,
      baseHashes,
      working: new Map(),
      count: previous?.count ?? 0,
      totalBytes: previous?.totalBytes ?? 0,
      added: new Set(),
      modified: new Set(),
      deleted: new Set(),
      skipped: new Map(),
      symlinkSkipped: new Set(),
      hashed: 0,
      reused: 0,
      bytesHashed: 0,
      blobsWritten: 0,
      scanned: 0,
    };
    if (loadSidecar && previous !== null) {
      const loaded = loadSkippedState(this.paths, previous.snapshotId);
      state.skipped = loaded.skipped;
      state.symlinkSkipped = loaded.symlinkSkipped;
    }
    return state;
  }

  public capture(options: CaptureOptions): SnapshotCaptureResult {
    const started = performance.now();
    const previous = this.loadManifestForCapture();
    let effectiveMode: SnapshotMode = options.mode;
    let state: CaptureState;

    if (effectiveMode === "incremental" && previous !== null) {
      const changed = [
        ...new Set((options.changedPaths ?? []).map((path) => normalizeRelativePath(path))),
      ].sort(comparePaths);
      const ignoreChanged = changed.some(
        (path) => path === ".gitignore" || path === ".chronos/ignore",
      );
      if (ignoreChanged) {
        // Ignore edits can add or remove arbitrary paths without the watcher
        // reporting each of them, so one incremental capture falls back to a
        // walk while keeping the requested mode.
        this.reloadIgnores();
        state = this.createState(previous, false);
        const seen = new Set<string>();
        this.walkDirectory(state, this.workspace, "", seen);
        for (const shard of previous.shards) {
          for (const path of shard.keys()) {
            if (!seen.has(path)) removeStateEntry(state, path);
          }
        }
      } else {
        state = this.createState(previous, true);
        for (const path of changed) this.applyChangedPath(state, path);
      }
    } else {
      if (effectiveMode === "incremental") effectiveMode = "reconcile";
      this.reloadIgnores();
      state = this.createState(previous, false);
      const seen = new Set<string>();
      this.walkDirectory(state, this.workspace, "", seen);
      if (previous !== null) {
        for (const shard of previous.shards) {
          for (const path of shard.keys()) {
            if (!seen.has(path)) removeStateEntry(state, path);
          }
        }
      }
    }

    return this.finishCapture({
      state,
      previous,
      effectiveMode,
      started,
      ...(options.throwOnDrift === undefined ? {} : { throwOnDrift: options.throwOnDrift }),
    });
  }

  private finishCapture(input: {
    state: CaptureState;
    previous: FileManifest | null;
    effectiveMode: SnapshotMode;
    started: number;
    throwOnDrift?: boolean;
  }): SnapshotCaptureResult {
    const { state, previous, effectiveMode } = input;
    this.enforceAggregateCaps(state);
    let driftPaths: string[] = [];
    if (previous !== null && effectiveMode !== "incremental") {
      const changed = new Set<string>();
      for (const path of state.added) changed.add(path);
      for (const path of state.modified) changed.add(path);
      for (const path of state.deleted) changed.add(path);
      driftPaths = [...changed].sort(comparePaths);
    }

    const shardHashes = new Array<string>(MANIFEST_SHARDS);
    const finalShards: ReadonlyMap<string, FileManifestEntry>[] = new Array(MANIFEST_SHARDS);
    let shardsWritten = 0;
    let bytesWritten = 0;
    for (let index = 0; index < MANIFEST_SHARDS; index += 1) {
      const working = state.working.get(index);
      if (working !== undefined) {
        const text = encodeShard(working);
        const hash = text === EMPTY_SHARD_TEXT ? EMPTY_SHARD_HASH : sha256(text);
        if (hash !== state.baseHashes[index]) {
          if (hash !== EMPTY_SHARD_HASH && writeIfAbsent(shardFile(this.paths, hash), text)) {
            bytesWritten += Buffer.byteLength(text);
            shardsWritten += 1;
          }
        }
        shardHashes[index] = hash;
        finalShards[index] = working;
      } else {
        shardHashes[index] = state.baseHashes[index] ?? EMPTY_SHARD_HASH;
        finalShards[index] = previous?.shards[index] ?? EMPTY_MAP;
      }
    }

    const finalized = finalizeManifest({
      paths: this.paths,
      shards: finalShards,
      shardHashes,
      count: state.count,
      totalBytes: state.totalBytes,
      previousSnapshotId: previous?.snapshotId ?? null,
      bytesWritten,
    });
    saveSkippedState(
      this.paths,
      finalized.manifest.snapshotId,
      state.skipped,
      state.symlinkSkipped,
    );
    this.manifest = finalized.manifest;

    const skippedFiles = [...state.skipped.values()].sort((a, b) => comparePaths(a.path, b.path));
    const symlinkSkipped = [...state.symlinkSkipped].sort();
    const submodules: SubmoduleRecord[] = [];
    for (const shard of finalized.manifest.shards) {
      for (const entry of shard.values()) {
        if (entry.mode === "160000") submodules.push({ path: entry.path, commit: entry.gitOid });
      }
    }
    submodules.sort((a, b) => comparePaths(a.path, b.path));
    const drift = { changed: driftPaths.length > 0, paths: driftPaths };
    const result: SnapshotCaptureResult = {
      manifest: finalized.manifest,
      snapshot_id: finalized.manifest.snapshotId,
      mode: effectiveMode,
      added: [...state.added].sort(comparePaths),
      modified: [...state.modified].sort(comparePaths),
      deleted: [...state.deleted].sort(comparePaths),
      skipped_files: skippedFiles,
      symlink_skipped: symlinkSkipped,
      submodules,
      partial: skippedFiles.length > 0,
      warnings: makeWarnings(skippedFiles, symlinkSkipped),
      hashed: state.hashed,
      reused: state.reused,
      bytes_hashed: state.bytesHashed,
      blobs_written: state.blobsWritten,
      scanned: state.scanned,
      shards_written: shardsWritten,
      manifest_bytes_written: finalized.bytes_written,
      drift,
      duration_ms: { manifest: performance.now() - input.started },
    };
    if (input.throwOnDrift === true && drift.changed) {
      throw new ChronosError(
        "WATCHER_DRIFT",
        `reconciliation found ${drift.paths.length} path(s) differing from the manifest`,
        {
          hint: "The watcher missed changes; the manifest was rebuilt from the worktree before the next checkpoint.",
          details: {
            drifted_files: drift.paths,
            snapshot_id: finalized.manifest.snapshotId,
            previous_snapshot_id: previous?.snapshotId ?? null,
          },
        },
      );
    }
    return result;
  }

  /** Full reconciliation sweep; raises WATCHER_DRIFT when the worktree differs. */
  public reconcile(options: { throwOnDrift?: boolean } = {}): SnapshotCaptureResult {
    return this.capture({
      mode: "reconcile",
      throwOnDrift: options.throwOnDrift ?? true,
    });
  }

  public checkpointSnapshot(options: CheckpointSnapshotOptions): CheckpointSnapshotResult {
    const capture = this.capture({
      mode: options.captureMode ?? "incremental",
      ...(options.changedPaths === undefined ? {} : { changedPaths: options.changedPaths }),
      ...(options.throwOnDrift === undefined ? {} : { throwOnDrift: options.throwOnDrift }),
    });
    const git = this.materializeGit(capture.manifest, {
      branch: options.branch,
      message: options.message,
      createdAt: options.createdAt,
      ...(options.parentCommitHash === undefined
        ? {}
        : { parentCommitHash: options.parentCommitHash }),
      ...(options.mode === undefined ? {} : { mode: options.mode }),
      ...(options.leaseTimeoutMs === undefined ? {} : { leaseTimeoutMs: options.leaseTimeoutMs }),
    });
    return { manifest: capture.manifest, capture, git };
  }

  private oidLength(): number {
    return this.format === "sha256" ? 64 : 40;
  }

  private readIndexMeta(): IndexMeta | null {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.paths.indexMetaFile, "utf8"));
    } catch {
      return null;
    }
    if (typeof parsed !== "object" || parsed === null) return null;
    const meta = parsed as Partial<IndexMeta>;
    if (
      meta.version !== 1 ||
      typeof meta.snapshot_id !== "string" ||
      typeof meta.entry_count !== "number" ||
      (meta.object_format !== "sha1" && meta.object_format !== "sha256")
    ) {
      return null;
    }
    return {
      version: 1,
      snapshot_id: meta.snapshot_id,
      entry_count: meta.entry_count,
      object_format: meta.object_format,
    };
  }

  private writeIndexMeta(meta: IndexMeta): void {
    writeAtomic(this.paths.indexMetaFile, `${JSON.stringify(meta)}\n`);
  }

  private ensureGitObject(entry: FileManifestEntry): boolean {
    const blobPath = blobFile(this.paths, entry.hash);
    let content: Buffer;
    try {
      content = readFileSync(blobPath);
    } catch (error) {
      throw new ChronosError(
        "INTERNAL",
        `snapshot blob ${entry.hash} for ${entry.path} is missing: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (sha256(content) !== entry.hash) {
      throw new ChronosError(
        "INTERNAL",
        `snapshot blob ${entry.hash} for ${entry.path} failed its checksum`,
      );
    }
    const oid = gitBlobOid(content, this.format);
    if (oid !== entry.gitOid) {
      throw new ChronosError(
        "INTERNAL",
        `snapshot blob ${entry.hash} for ${entry.path} has the wrong git object id`,
      );
    }
    const objectPath = join(this.location.git_dir, "objects", oid.slice(0, 2), oid.slice(2));
    if (existsSync(objectPath)) return false;
    const header = Buffer.from(`blob ${content.length}\0`, "utf8");
    writeAtomic(objectPath, deflateSync(Buffer.concat([header, content])), 0o444);
    return true;
  }

  public materializeGit(manifest: FileManifest, options: MaterializeOptions): GitMaterialization {
    const mode = options.mode ?? "manifest";
    const branch = validateBranchName(options.branch);
    if (!Number.isFinite(options.createdAt)) {
      throw new ChronosError(
        "INVALID_REQUEST",
        `createdAt must be a finite epoch-millisecond value, got ${options.createdAt}`,
      );
    }
    if (options.message.length === 0) {
      throw new ChronosError("INVALID_REQUEST", "snapshot commit message cannot be empty");
    }
    const ref = `refs/chronos/${branch}`;
    const lease = acquireIndexLease(
      this.location.index_file,
      options.leaseTimeoutMs === undefined ? {} : { timeoutMs: options.leaseTimeoutMs },
    );
    try {
      const env = gitEnvironment({
        gitDir: this.location.git_dir,
        worktree: this.workspace,
        indexFile: this.location.index_file,
        createdAt: options.createdAt,
        ...(this.env === undefined ? {} : { base: this.env }),
        platform: this.platform,
      });

      let parent: string | null;
      if (options.parentCommitHash !== undefined) {
        if (options.parentCommitHash === null) {
          parent = null;
        } else {
          const normalized = options.parentCommitHash.toLowerCase();
          if (!validateOid(normalized, this.format)) {
            throw new ChronosError(
              "INVALID_REQUEST",
              `invalid parent commit id "${options.parentCommitHash}"`,
            );
          }
          parent = normalized;
        }
      } else {
        const resolved = this.runGit(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], {
          cwd: this.workspace,
          env,
        });
        if (resolved.error !== null) {
          throw new ChronosError("INTERNAL", `git rev-parse failed: ${resolved.error}`);
        }
        if (resolved.status === 0) {
          const value = resolved.stdout.trim().toLowerCase();
          if (!validateOid(value, this.format)) {
            throw new ChronosError(
              "INTERNAL",
              `git rev-parse returned an invalid commit id for ${ref}`,
            );
          }
          parent = value;
        } else if (resolved.stderr.trim().length === 0) {
          parent = null;
        } else {
          throw new ChronosError(
            "INTERNAL",
            `git rev-parse failed: ${resolved.stderr.trim() || `exit ${resolved.status}`}`,
          );
        }
      }

      const inspection = inspectIndexFile(this.location.index_file, { objectFormat: this.format });
      let indexRebuilt = false;
      let rebuildReason: string | null = null;
      let entriesUpdated = 0;
      let gitObjectsWritten = 0;
      let treeHash: string;

      if (mode === "full") {
        if (inspection.corrupt || !inspection.present) {
          if (inspection.corrupt) removeIndexFile(this.location.index_file);
          indexRebuilt = true;
          rebuildReason = inspection.present ? (inspection.reason ?? "corrupt index") : "missing";
        }
        runGitChecked(this.runGit, ["add", "-A", "--", "."], env, "git add -A", {
          cwd: this.workspace,
        });
        treeHash = runGitChecked(this.runGit, ["write-tree"], env, "git write-tree", {
          cwd: this.workspace,
        }).trim();
        if (!validateOid(treeHash, this.format)) {
          throw new ChronosError("INTERNAL", "git write-tree returned an invalid tree id");
        }
        rmSync(this.paths.indexMetaFile, { force: true });
      } else {
        const meta = this.readIndexMeta();
        let previousIndexed: FileManifest | null = null;
        if (
          inspection.valid &&
          meta !== null &&
          meta.version === 1 &&
          meta.object_format === this.format
        ) {
          try {
            const candidate = loadManifest(this.paths, meta.snapshot_id);
            if (
              candidate.count === meta.entry_count &&
              inspection.entry_count === candidate.count
            ) {
              previousIndexed = candidate;
            }
          } catch {
            previousIndexed = null;
          }
        }
        if (previousIndexed === null) {
          indexRebuilt = true;
          rebuildReason = !inspection.present
            ? "missing"
            : inspection.corrupt
              ? (inspection.reason ?? "corrupt index")
              : meta === null
                ? "missing metadata"
                : "index is out of sync with manifest";
          removeIndexFile(this.location.index_file);
        }
        const lines: string[] = [];
        const emitEntry = (entry: FileManifestEntry): void => {
          if (entry.mode !== "160000" && this.ensureGitObject(entry)) {
            gitObjectsWritten += 1;
          }
          lines.push(`${entry.mode} ${entry.gitOid} 0\t${entry.path}\0`);
          entriesUpdated += 1;
        };
        if (previousIndexed !== null) {
          for (const old of previousIndexed.entries()) {
            if (manifest.get(old.path) === undefined) {
              lines.push(`0 ${"0".repeat(this.oidLength())} 0\t${old.path}\0`);
              entriesUpdated += 1;
            }
          }
          for (const now of manifest.entries()) {
            const old = previousIndexed.get(now.path);
            if (old !== undefined && old.mode === now.mode && old.gitOid === now.gitOid) {
              continue;
            }
            emitEntry(now);
          }
        } else {
          for (const now of manifest.entries()) emitEntry(now);
        }
        if (lines.length > 0) {
          runGitChecked(
            this.runGit,
            ["update-index", "-z", "--index-info"],
            env,
            "git update-index",
            { cwd: this.workspace, input: lines.join("") },
          );
        } else if (previousIndexed === null) {
          runGitChecked(this.runGit, ["read-tree", "--empty"], env, "git read-tree --empty", {
            cwd: this.workspace,
          });
        }
        treeHash = runGitChecked(this.runGit, ["write-tree"], env, "git write-tree", {
          cwd: this.workspace,
        }).trim();
        if (!validateOid(treeHash, this.format)) {
          throw new ChronosError("INTERNAL", "git write-tree returned an invalid tree id");
        }
      }

      const commitArgs = [
        "commit-tree",
        treeHash,
        ...(parent === null ? [] : ["-p", parent]),
        "-m",
        options.message,
      ];
      const commitHash = runGitChecked(this.runGit, commitArgs, env, "git commit-tree", {
        cwd: this.workspace,
      }).trim();
      if (!validateOid(commitHash, this.format)) {
        throw new ChronosError("INTERNAL", "git commit-tree returned an invalid commit id");
      }
      runGitChecked(this.runGit, ["update-ref", ref, commitHash], env, "git update-ref", {
        cwd: this.workspace,
      });
      if (mode === "manifest") {
        this.writeIndexMeta({
          version: 1,
          snapshot_id: manifest.snapshotId,
          entry_count: manifest.count,
          object_format: this.format,
        });
      }
      return {
        mode,
        branch,
        ref,
        tree_hash: treeHash,
        commit_hash: commitHash,
        parent_commit_hash: parent,
        entries: manifest.count,
        index_rebuilt: indexRebuilt,
        rebuild_reason: rebuildReason,
        index_entries_updated: entriesUpdated,
        git_objects_written: gitObjectsWritten,
      };
    } finally {
      lease.release();
    }
  }
}
