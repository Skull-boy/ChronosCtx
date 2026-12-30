import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChronosError } from "@chronos-ctx/shared-types";
import { afterEach, describe, expect, it } from "vitest";
import {
  acquireIndexLease,
  detectRepositoryObjectFormat,
  indexLeasePath,
  inspectIndexFile,
  removeIndexFile,
  withIndexLease,
  writeSyntheticIndex,
} from "./index-file.js";

const created: string[] = [];

function tempDir(): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "chronos-index-")));
  created.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of created.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe("inspectIndexFile", () => {
  it("accepts a checksum-valid index for sha1 and sha256", () => {
    const dir = tempDir();
    for (const format of ["sha1", "sha256"] as const) {
      const file = join(dir, `${format}.index`);
      writeSyntheticIndex(file, { objectFormat: format });
      const inspection = inspectIndexFile(file, { objectFormat: format });
      expect(inspection.present).toBe(true);
      expect(inspection.valid).toBe(true);
      expect(inspection.corrupt).toBe(false);
      expect(inspection.checksum_ok).toBe(true);
      expect(inspection.version).toBe(2);
      expect(inspection.entry_count).toBe(0);
    }
  });

  it("reports missing indexes without calling them corrupt", () => {
    const inspection = inspectIndexFile(join(tempDir(), "absent.index"));
    expect(inspection.present).toBe(false);
    expect(inspection.valid).toBe(false);
    expect(inspection.corrupt).toBe(false);
    expect(inspection.reason).toBe("missing");
  });

  it("detects bad signature, truncation and checksum corruption", () => {
    const dir = tempDir();
    const valid = join(dir, "valid.index");
    writeSyntheticIndex(valid);
    const bytes = readFileSync(valid);

    const truncated = join(dir, "truncated.index");
    writeFileSync(truncated, bytes.subarray(0, 8));
    expect(inspectIndexFile(truncated)).toMatchObject({ corrupt: true, reason: "truncated index" });

    const signature = join(dir, "signature.index");
    const badSig = Buffer.from(bytes);
    badSig.write("XXXX", 0, "ascii");
    writeFileSync(signature, badSig);
    expect(inspectIndexFile(signature)).toMatchObject({
      corrupt: true,
      reason: "bad index signature",
    });

    const checksum = join(dir, "checksum.index");
    const badChecksum = Buffer.from(bytes);
    badChecksum[badChecksum.length - 1] = (badChecksum[badChecksum.length - 1] ?? 0) ^ 0xff;
    writeFileSync(checksum, badChecksum);
    expect(inspectIndexFile(checksum)).toMatchObject({
      corrupt: true,
      reason: "index checksum mismatch",
      checksum_ok: false,
    });
    expect(inspectIndexFile(checksum, { objectFormat: "sha256" })).toMatchObject({ corrupt: true });
  });

  it("detects the repository object format from config", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "config"), "[core]\n\trepositoryformatversion = 0\n");
    expect(detectRepositoryObjectFormat(dir)).toBe("sha1");
    writeFileSync(
      join(dir, "config"),
      "[extensions]\n\tobjectFormat = sha256\n[core]\n\trepositoryformatversion = 1\n",
    );
    expect(detectRepositoryObjectFormat(dir)).toBe("sha256");
    expect(detectRepositoryObjectFormat(join(dir, "missing"))).toBe("sha1");
  });

  it("removes the index and git's leftover lock file", () => {
    const dir = tempDir();
    const index = join(dir, "shadow.index");
    writeSyntheticIndex(index);
    writeFileSync(`${index}.lock`, "stale");
    removeIndexFile(index);
    expect(existsSync(index)).toBe(false);
    expect(existsSync(`${index}.lock`)).toBe(false);
  });
});

describe("index leases", () => {
  it("serialises one writer and releases cleanly", () => {
    const index = join(tempDir(), "shadow.index");
    const lease = acquireIndexLease(index);
    expect(existsSync(indexLeasePath(index))).toBe(true);
    expect(() => acquireIndexLease(index)).toThrowError(ChronosError);
    try {
      acquireIndexLease(index);
    } catch (error) {
      expect(error).toBeInstanceOf(ChronosError);
      expect((error as ChronosError).code).toBe("PROJECT_BUSY");
    }
    lease.release();
    expect(existsSync(indexLeasePath(index))).toBe(false);
    expect(withIndexLease(index, () => 42)).toBe(42);
  });

  it("takes over a stale lease whose process is gone", () => {
    const index = join(tempDir(), "shadow.index");
    writeFileSync(
      indexLeasePath(index),
      JSON.stringify({ pid: 999999, token: "dead", acquired_at: Date.now() }),
    );
    const lease = acquireIndexLease(index, { staleMs: 60_000 });
    expect(lease.token).not.toBe("dead");
    lease.release();
  });

  it("does not release another writer's lease", () => {
    const index = join(tempDir(), "shadow.index");
    const first = acquireIndexLease(index);
    writeFileSync(
      indexLeasePath(index),
      JSON.stringify({ pid: first.token.length, token: "someone-else", acquired_at: Date.now() }),
    );
    first.release();
    expect(existsSync(indexLeasePath(index))).toBe(true);
  });

  it("waits for a live lease up to the timeout", () => {
    const index = join(tempDir(), "shadow.index");
    const lease = acquireIndexLease(index, { isProcessAlive: () => true });
    const start = Date.now();
    expect(() =>
      acquireIndexLease(index, { timeoutMs: 20, pollMs: 5, isProcessAlive: () => true }),
    ).toThrowError(ChronosError);
    expect(Date.now() - start).toBeGreaterThanOrEqual(10);
    lease.release();
  });
});
