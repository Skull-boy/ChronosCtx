import { spawnSync } from "node:child_process";
import { statfsSync, statSync } from "node:fs";
import { detectWindowsDefender, probeFilesystem } from "@chronos-ctx/shadow-git";
import { PORT_RANGE } from "../config.js";
import {
  isPortFree,
  isProcessAlive,
  listListeningPorts,
  readDaemonLockFor,
  readDaemonState,
} from "../daemon/lifecycle.js";
import type { Engine } from "../engine.js";

/**
 * `chronos doctor` checks (roadmap 1.9/1.10).
 *
 * The checks are deliberately read-only: doctor reports, it does not repair.
 * A clean home has no daemon state and no listeners in the per-user port range,
 * so every check is green there (gate 1.16).
 */

export const MIN_FREE_BYTES = 100 * 1024 * 1024;
export const MIN_GIT_MAJOR = 2;
export const MIN_GIT_MINOR = 30;

export interface DoctorCheck {
  name: string;
  ok: boolean;
  detail: string;
}

function formatBytes(bytes: number): string {
  const mib = bytes / (1024 * 1024);
  if (mib >= 1024) return `${(mib / 1024).toFixed(1)} GiB`;
  return `${mib.toFixed(0)} MiB`;
}

function nodeCheck(): DoctorCheck {
  const [major = 0, minor = 0] = process.versions.node.split(".").map(Number);
  const ok = major > 22 || (major === 22 && minor >= 15);
  return {
    name: "node",
    ok,
    detail: `${process.versions.node} (requires >= 22.15)`,
  };
}

async function databaseIntegrity(engine: Engine): Promise<DoctorCheck> {
  const result = await engine.db.execute("PRAGMA integrity_check");
  const messages = result.rows.map((row) => String(row.integrity_check ?? ""));
  const ok = messages.length === 1 && messages[0] === "ok";
  return {
    name: "database_integrity",
    ok,
    detail: ok ? "ok" : messages.slice(0, 3).join("; ") || "no result",
  };
}

function diskCheck(home: string): DoctorCheck {
  try {
    const stats = statfsSync(home);
    const free = Number(stats.bavail) * Number(stats.bsize);
    return {
      name: "disk_space",
      ok: Number.isFinite(free) && free >= MIN_FREE_BYTES,
      detail: `${formatBytes(free)} free (minimum ${formatBytes(MIN_FREE_BYTES)})`,
    };
  } catch (error) {
    return {
      name: "disk_space",
      ok: false,
      detail: `unavailable: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

function gitCheck(): DoctorCheck {
  const result = spawnSync("git", ["--version"], {
    encoding: "utf8",
    timeout: 5_000,
    windowsHide: true,
  });
  if (result.error !== undefined || result.status !== 0) {
    return {
      name: "git",
      ok: false,
      detail: result.error?.message ?? "git is not on PATH",
    };
  }
  const output = `${result.stdout ?? ""}`.trim();
  const match = /git version (\d+)\.(\d+)/u.exec(output);
  const major = Number(match?.[1] ?? 0);
  const minor = Number(match?.[2] ?? 0);
  const ok = major > MIN_GIT_MAJOR || (major === MIN_GIT_MAJOR && minor >= MIN_GIT_MINOR);
  return {
    name: "git",
    ok,
    detail: `${output || "unknown"} (requires >= ${MIN_GIT_MAJOR}.${MIN_GIT_MINOR})`,
  };
}

function filesystemCheck(home: string): DoctorCheck {
  const probe = probeFilesystem(home);
  return {
    name: "filesystem",
    ok: probe.safe,
    detail: `${probe.kind}, ${probe.fs_type ?? "unknown"}: ${probe.evidence}`,
  };
}

function windowsDefenderCheck(): DoctorCheck {
  const defender = detectWindowsDefender();
  return {
    name: "windows_defender",
    ok: true,
    detail:
      defender.present === null
        ? "not applicable"
        : `${defender.present ? "present" : "not detected"} (reported only; scans change latency)`,
  };
}

/** Scan the per-user range, allowing the current daemon's own live port. */
async function portCheck(engine: Engine): Promise<DoctorCheck> {
  const state = await readDaemonState(engine.config.home);
  const ownPort = state !== null && isProcessAlive(state.pid) ? state.port : null;
  const listeners = await listListeningPorts();
  const collisions: Array<{ port: number; pids: number[] }> = [];

  for (let port = PORT_RANGE.start; port <= PORT_RANGE.end; port += 1) {
    if (port === ownPort) continue;
    if (await isPortFree(port)) continue;
    collisions.push({ port, pids: listeners.get(port) ?? [] });
  }

  if (collisions.length === 0) {
    return {
      name: "ports",
      ok: true,
      detail:
        `none detected in ${PORT_RANGE.start}-${PORT_RANGE.end}` +
        (ownPort === null ? "" : ` (own daemon port ${ownPort})`),
    };
  }

  const detail = collisions
    .map(({ port, pids }) => (pids.length === 0 ? `${port}` : `${port} (pid ${pids.join(",")})`))
    .join(", ");
  return {
    name: "ports",
    ok: false,
    detail: `occupied: ${detail}`,
  };
}

async function daemonStateCheck(engine: Engine): Promise<DoctorCheck> {
  const home = engine.config.home;
  const state = await readDaemonState(home);
  const lock = await readDaemonLockFor(home);

  if (state === null && lock === null) {
    return { name: "daemon_state", ok: true, detail: "no daemon state" };
  }
  if (state !== null && !isProcessAlive(state.pid)) {
    return {
      name: "daemon_state",
      ok: false,
      detail: `stale daemon.json for dead pid ${state.pid}`,
    };
  }
  if (lock !== null && !isProcessAlive(lock.pid)) {
    return {
      name: "daemon_state",
      ok: false,
      detail: `stale daemon.lock for dead pid ${lock.pid}`,
    };
  }
  if (state === null && lock !== null) {
    return {
      name: "daemon_state",
      ok: false,
      detail: `lock held by pid ${lock.pid} but no discovery file`,
    };
  }
  if (state !== null && lock === null) {
    return {
      name: "daemon_state",
      ok: false,
      detail: `daemon pid ${state.pid} is alive but the lock is missing`,
    };
  }
  if (state === null || lock === null) {
    return { name: "daemon_state", ok: true, detail: "no daemon state" };
  }
  if (state.pid !== lock.pid) {
    return {
      name: "daemon_state",
      ok: false,
      detail: `discovery pid ${state.pid} does not match lock pid ${lock.pid}`,
    };
  }
  if (state.port === PORT_RANGE.reserved) {
    return {
      name: "daemon_state",
      ok: false,
      detail: `daemon is using the reserved port ${PORT_RANGE.reserved}`,
    };
  }
  if (state.protocol === "http" && (state.port === null || state.url === null)) {
    return {
      name: "daemon_state",
      ok: false,
      detail: "HTTP daemon state is missing its port or url",
    };
  }
  if (state.protocol === "ipc" && state.ipc_path === null) {
    return {
      name: "daemon_state",
      ok: false,
      detail: "IPC daemon state is missing ipc_path",
    };
  }
  if (state.ipc_path !== null && process.platform !== "win32") {
    try {
      if (!statSync(state.ipc_path).isSocket()) {
        return {
          name: "daemon_state",
          ok: false,
          detail: `${state.ipc_path} is not a socket`,
        };
      }
    } catch {
      return {
        name: "daemon_state",
        ok: false,
        detail: `IPC socket ${state.ipc_path} is missing`,
      };
    }
  }

  return {
    name: "daemon_state",
    ok: true,
    detail: `pid ${state.pid} (${state.protocol})`,
  };
}

export interface DoctorOptions {
  /** Rebuild missing or corrupt shadow repositories. Off by default. */
  repair?: boolean;
}

export async function collectDoctorChecks(
  engine: Engine,
  options: DoctorOptions = {},
): Promise<DoctorCheck[]> {
  const status = await engine.status();
  const home = engine.config.home;
  return [
    nodeCheck(),
    await databaseIntegrity(engine),
    {
      name: "schema",
      ok: !status.schema.pending,
      detail: `v${status.schema.current} (latest ${status.schema.latest})`,
    },
    {
      name: "journal_mode",
      ok: status.database.journalMode === "wal",
      detail: status.database.journalMode,
    },
    {
      name: "foreign_keys",
      ok: status.database.foreignKeys,
      detail: status.database.foreignKeys ? "on" : "off",
    },
    {
      name: "busy_timeout",
      ok: status.database.busyTimeoutMs === 5000,
      detail: `${status.database.busyTimeoutMs} ms`,
    },
    diskCheck(home),
    gitCheck(),
    filesystemCheck(home),
    windowsDefenderCheck(),
    await portCheck(engine),
    await daemonStateCheck(engine),
    await engine.shadow.doctorCheck(options.repair === true),
  ];
}
