import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PORT_RANGE } from "../config.js";
import {
  acquireDaemonLock,
  clearDaemonState,
  isPortFree,
  releaseDaemonLock,
  writeDaemonState,
} from "../daemon/lifecycle.js";
import { type Engine, openEngine } from "../engine.js";
import { collectDoctorChecks, type DoctorCheck } from "./doctor.js";

let dir: string;
let engine: Engine;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "chronos-doctor-"));
  engine = await openEngine({ home: dir });
});

afterEach(async () => {
  await clearDaemonState(dir);
  await releaseDaemonLock(dir);
  engine.close();
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  } catch {
    // Windows can hold a WAL handle briefly.
  }
});

function byName(checks: readonly DoctorCheck[], name: string): DoctorCheck {
  const found = checks.find((check) => check.name === name);
  if (found === undefined) throw new Error(`missing doctor check ${name}`);
  return found;
}

describe("doctor checks", () => {
  it("is all green on a clean home and covers the expanded set", async () => {
    const checks = await collectDoctorChecks(engine);

    expect(checks.length).toBeGreaterThanOrEqual(11);
    expect(checks.map((check) => check.name)).toEqual(
      expect.arrayContaining([
        "node",
        "database_integrity",
        "schema",
        "journal_mode",
        "foreign_keys",
        "busy_timeout",
        "disk_space",
        "git",
        "filesystem",
        "windows_defender",
        "ports",
        "daemon_state",
        "shadow_repositories",
      ]),
    );
    for (const check of checks) {
      expect(check.ok, `${check.name}: ${check.detail}`).toBe(true);
    }
    expect(byName(checks, "database_integrity").detail).toBe("ok");
    expect(byName(checks, "daemon_state").detail).toBe("no daemon state");
  });

  it("fails on a stale discovery file for a dead pid", async () => {
    await writeDaemonState(dir, {
      version: 1,
      pid: 999_999,
      protocol: "http",
      port: PORT_RANGE.start,
      url: `http://127.0.0.1:${PORT_RANGE.start}`,
      ipc_path: null,
      started_at: 0,
      cli_version: "test",
    });

    const checks = await collectDoctorChecks(engine);
    const daemon = byName(checks, "daemon_state");
    expect(daemon.ok).toBe(false);
    expect(daemon.detail).toContain("stale");
  });

  it("fails when a port in the per-user range is occupied", async () => {
    let server: Server | undefined;
    let occupied: number | undefined;
    for (let port = PORT_RANGE.start; port <= PORT_RANGE.end; port += 1) {
      if (port === PORT_RANGE.reserved) continue;
      if (!(await isPortFree(port))) continue;
      const candidate = createServer();
      const listening = await new Promise<boolean>((resolve) => {
        candidate.once("error", () => resolve(false));
        candidate.once("listening", () => resolve(true));
        candidate.listen(port, "127.0.0.1");
      });
      if (listening) {
        server = candidate;
        occupied = port;
        break;
      }
      candidate.close();
    }

    expect(server, "no free port in the doctor range").toBeDefined();
    expect(occupied).toBeDefined();

    const checks = await collectDoctorChecks(engine);
    const ports = byName(checks, "ports");
    expect(ports.ok).toBe(false);
    expect(ports.detail).toContain(String(occupied));

    await new Promise<void>((resolve) => {
      server?.close(() => resolve());
    });
  });

  it("accepts consistent daemon state and lock for the current process", async () => {
    const state = {
      version: 1 as const,
      pid: process.pid,
      protocol: "http" as const,
      port: PORT_RANGE.start,
      url: `http://127.0.0.1:${PORT_RANGE.start}`,
      ipc_path: null,
      started_at: Date.now(),
      cli_version: "test",
    };
    await writeDaemonState(dir, state);
    const lock = await acquireDaemonLock(dir, {
      pid: process.pid,
      protocol: "http",
      created_at: Date.now(),
    });
    expect(lock.acquired).toBe(true);

    const checks = await collectDoctorChecks(engine);
    const daemon = byName(checks, "daemon_state");
    expect(daemon.ok, daemon.detail).toBe(true);
    expect(daemon.detail).toContain(String(process.pid));
  });
});
