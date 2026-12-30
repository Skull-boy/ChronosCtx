import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { ChronosError } from "@chronos-ctx/shared-types";
import type { ObjectFormat } from "./probe.js";

/**
 * Persistent `GIT_INDEX_FILE` management (roadmap §2.2, ADR-0004).
 *
 * The shadow index is a git index file like any other, so its integrity is
 * checked against the trailing object-format checksum instead of trusting that
 * a previous process left a coherent file. A corrupt index is never patched:
 * the caller removes it and rebuilds from the canonical manifest.
 *
 * Access is serialised by an advisory lease beside the index file. The daemon
 * still holds the branch write lease from the database; this lease closes the
 * smaller window between two processes that both believe they own the shadow
 * index (for example, a daemon restart overlapping a CLI command).
 */

export interface IndexInspection {
  path: string;
  present: boolean;
  valid: boolean;
  corrupt: boolean;
  reason: string | null;
  version: number | null;
  entry_count: number | null;
  checksum_ok: boolean;
  size: number;
}

export const INDEX_SIGNATURE = "DIRC";
const INDEX_HEADER_BYTES = 12;

export function indexChecksumLength(format: ObjectFormat): number {
  return format === "sha256" ? 32 : 20;
}

/** Read `extensions.objectFormat` from a shadow repository's config, defaulting to sha1. */
export function detectRepositoryObjectFormat(gitDir: string): ObjectFormat {
  try {
    const text = readFileSync(join(gitDir, "config"), "utf8");
    const match = /^\s*objectformat\s*=\s*sha256\s*$/imu.exec(text);
    return match === null ? "sha1" : "sha256";
  } catch {
    return "sha1";
  }
}

export function inspectIndexFile(
  path: string,
  options: { objectFormat?: ObjectFormat } = {},
): IndexInspection {
  const format = options.objectFormat ?? "sha1";
  const checksumLength = indexChecksumLength(format);
  if (!existsSync(path)) {
    return {
      path,
      present: false,
      valid: false,
      corrupt: false,
      reason: "missing",
      version: null,
      entry_count: null,
      checksum_ok: false,
      size: 0,
    };
  }

  let buffer: Buffer;
  try {
    buffer = readFileSync(path);
  } catch (error) {
    return {
      path,
      present: true,
      valid: false,
      corrupt: true,
      reason: `unreadable: ${error instanceof Error ? error.message : String(error)}`,
      version: null,
      entry_count: null,
      checksum_ok: false,
      size: 0,
    };
  }

  const base = {
    path,
    present: true,
    valid: false,
    corrupt: false,
    version: null as number | null,
    entry_count: null as number | null,
    checksum_ok: false,
    size: buffer.length,
  };

  if (buffer.length < INDEX_HEADER_BYTES + checksumLength) {
    return { ...base, corrupt: true, reason: "truncated index" };
  }
  if (buffer.subarray(0, 4).toString("ascii") !== INDEX_SIGNATURE) {
    return { ...base, corrupt: true, reason: "bad index signature" };
  }
  const version = buffer.readUInt32BE(4);
  if (version < 2 || version > 4) {
    return { ...base, corrupt: true, reason: `unsupported index version ${version}` };
  }
  const entryCount = buffer.readUInt32BE(8);
  const body = buffer.subarray(0, buffer.length - checksumLength);
  const expected = buffer.subarray(buffer.length - checksumLength);
  const actual = createHash(format).update(body).digest();
  const checksumOk = actual.length === expected.length && actual.equals(expected);
  if (!checksumOk) {
    return {
      ...base,
      corrupt: true,
      reason: "index checksum mismatch",
      version,
      entry_count: entryCount,
      checksum_ok: false,
    };
  }
  return {
    ...base,
    valid: true,
    reason: null,
    version,
    entry_count: entryCount,
    checksum_ok: true,
  };
}

export interface IndexLeaseOptions {
  /** A lease older than this is taken over (default 30 s). */
  staleMs?: number;
  /** Wait this long for a live lease before returning PROJECT_BUSY (default 0). */
  timeoutMs?: number;
  pollMs?: number;
  /** Test seam: true when the owner process is still alive. */
  isProcessAlive?: (pid: number) => boolean;
}

export interface IndexLease {
  readonly lockFile: string;
  readonly indexFile: string;
  readonly token: string;
  release(): void;
}

export function indexLeasePath(indexFile: string): string {
  return `${indexFile}.chronos-lease`;
}

function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function sleepSync(ms: number): void {
  const shared = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(shared), 0, 0, ms);
}

interface LeaseOwner {
  pid: number | null;
  token: string | null;
  acquired_at: number | null;
}

function readLeaseOwner(lockFile: string): LeaseOwner {
  try {
    const parsed = JSON.parse(readFileSync(lockFile, "utf8")) as Record<string, unknown>;
    return {
      pid: typeof parsed.pid === "number" ? parsed.pid : null,
      token: typeof parsed.token === "string" ? parsed.token : null,
      acquired_at: typeof parsed.acquired_at === "number" ? parsed.acquired_at : null,
    };
  } catch {
    return { pid: null, token: null, acquired_at: null };
  }
}

function leaseIsStale(
  lockFile: string,
  owner: LeaseOwner,
  staleMs: number,
  alive: (pid: number) => boolean,
): boolean {
  if (owner.pid !== null && !alive(owner.pid)) return true;
  const now = Date.now();
  if (owner.acquired_at !== null && now - owner.acquired_at > staleMs) return true;
  try {
    const modified = statSync(lockFile).mtimeMs;
    if (now - modified > staleMs) return true;
  } catch {
    // The file disappeared between read and stat; retry will re-create it.
    return true;
  }
  return false;
}

export function acquireIndexLease(indexFile: string, options: IndexLeaseOptions = {}): IndexLease {
  const staleMs = options.staleMs ?? 30_000;
  const timeoutMs = options.timeoutMs ?? 0;
  const pollMs = options.pollMs ?? 10;
  const alive = options.isProcessAlive ?? processAlive;
  const lockFile = indexLeasePath(indexFile);
  mkdirSync(dirname(lockFile), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + timeoutMs;
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;

  for (;;) {
    try {
      const fd = openSync(lockFile, "wx", 0o600);
      try {
        writeFileSync(
          fd,
          JSON.stringify({ pid: process.pid, token, acquired_at: Date.now() }),
          "utf8",
        );
      } finally {
        closeSync(fd);
      }
      let released = false;
      return {
        lockFile,
        indexFile,
        token,
        release(): void {
          if (released) return;
          released = true;
          const owner = readLeaseOwner(lockFile);
          if (owner.token === token) rmSync(lockFile, { force: true });
        },
      };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") {
        throw new ChronosError("INTERNAL", `cannot acquire index lease ${lockFile}`, {
          details: { error: error instanceof Error ? error.message : String(error) },
        });
      }
      const owner = readLeaseOwner(lockFile);
      if (leaseIsStale(lockFile, owner, staleMs, alive)) {
        rmSync(lockFile, { force: true });
        continue;
      }
      if (Date.now() < deadline) {
        sleepSync(Math.min(pollMs, Math.max(1, deadline - Date.now())));
        continue;
      }
      throw new ChronosError(
        "PROJECT_BUSY",
        `shadow index ${indexFile} is leased by another writer`,
        {
          retriable: true,
          retryAfterMs: 50,
          hint: "Another checkpoint or rewind is using this project's shadow index; retry shortly.",
          details: {
            index_file: indexFile,
            lease_file: lockFile,
            owner_pid: owner.pid,
          },
        },
      );
    }
  }
}

export function withIndexLease<T>(
  indexFile: string,
  fn: (lease: IndexLease) => T,
  options: IndexLeaseOptions = {},
): T {
  const lease = acquireIndexLease(indexFile, options);
  try {
    return fn(lease);
  } finally {
    lease.release();
  }
}

/** Remove a corrupt index and git's own leftover lock file before a rebuild. */
export function removeIndexFile(indexFile: string): void {
  rmSync(indexFile, { force: true });
  rmSync(`${indexFile}.lock`, { force: true });
}

/** Exposed for tests: build a checksum-valid empty index for an object format. */
export function writeSyntheticIndex(
  path: string,
  options: { objectFormat?: ObjectFormat; version?: number; entryCount?: number } = {},
): void {
  const format = options.objectFormat ?? "sha1";
  const version = options.version ?? 2;
  const header = Buffer.alloc(INDEX_HEADER_BYTES);
  header.write(INDEX_SIGNATURE, 0, "ascii");
  header.writeUInt32BE(version, 4);
  header.writeUInt32BE(options.entryCount ?? 0, 8);
  const digest = createHash(format).update(header).digest();
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, Buffer.concat([header, digest]));
}
