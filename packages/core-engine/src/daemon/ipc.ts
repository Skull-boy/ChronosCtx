import { chmodSync, mkdirSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { dirname, join, resolve } from "node:path";
import {
  ChronosError,
  type EnforcementTier,
  type SourceSurface,
  toToolErrorBody,
} from "@chronos-ctx/shared-types";
import { sha256Hex } from "../content/hash.js";
import type { Engine } from "../engine.js";
import type { DaemonLogEvent } from "./server.js";
import { dispatchTool, type ToolContext } from "./tools.js";

/**
 * Newline-delimited JSON over a local IPC endpoint (roadmap 1.9).
 *
 * The transport is the capability boundary: a POSIX unix socket at
 * `run/daemon.sock` with mode 0600, or a per-user Windows named pipe whose name
 * includes a hash of CHRONOS_HOME. A same-user process could read the bearer
 * token file anyway, so IPC does not add token auth; it does keep the daemon
 * off TCP entirely when `--ipc-only` is used.
 *
 * Request:  {"id":1,"tool":"context_boot","params":{...}}\n
 * Response: {"id":1,"ok":true,"result":{...}}\n
 *           {"id":1,"ok":false,"error":{code,message,retriable,...}}\n
 */

export const MAX_IPC_FRAME_BYTES = 1024 * 1024;

export interface IpcServerOptions {
  engine: Engine;
  /** Authenticated transport surface for every IPC call. */
  surface?: SourceSurface;
  /** Authenticated enforcement tier for every IPC call. */
  tier?: EnforcementTier;
  version?: string;
  pid?: number;
  /** Maximum bytes for one newline-delimited frame. */
  maxFrameBytes?: number;
  logger?: (event: DaemonLogEvent) => void;
}

interface IpcResponse {
  id: string | number | null;
  ok: boolean;
  result?: object;
  error?: ReturnType<typeof toToolErrorBody>;
}

/**
 * Stable per-home endpoint. The Windows name is hashed so two homes on one
 * machine cannot collide; POSIX uses a filesystem path so permissions apply.
 */
export function ipcAddress(home: string): string {
  const resolved = resolve(home);
  if (process.platform === "win32") {
    return `\\\\.\\pipe\\chronos-ctx-${sha256Hex(resolved).slice(0, 16)}`;
  }
  return join(resolved, "run", "daemon.sock");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export class IpcServer {
  public readonly server: Server;
  private readonly engine: Engine;
  private readonly surface: SourceSurface;
  private readonly tier: EnforcementTier;
  private readonly version: string;
  private readonly pid: number;
  private readonly maxFrameBytes: number;
  private readonly logger: ((event: DaemonLogEvent) => void) | undefined;
  private readonly sockets = new Set<Socket>();
  private readonly buffers = new Map<Socket, Buffer>();
  private readonly queues = new Map<Socket, Promise<void>>();
  private addressValue: string | null = null;
  private started = false;

  public constructor(options: IpcServerOptions) {
    this.engine = options.engine;
    this.surface = options.surface ?? "cli";
    this.tier = options.tier ?? "T1";
    this.version = options.version ?? "0.0.0";
    this.pid = options.pid ?? process.pid;
    this.maxFrameBytes = options.maxFrameBytes ?? MAX_IPC_FRAME_BYTES;
    this.logger = options.logger;

    this.server = createServer((socket) => this.accept(socket));
    this.server.on("error", (error: Error) => {
      this.logger?.({ event: "ipc_error", message: error.message });
    });
  }

  /** The endpoint, or null before `start()`. */
  public get address(): string | null {
    return this.addressValue;
  }

  public async start(): Promise<string> {
    if (this.started && this.addressValue !== null) return this.addressValue;

    const address = ipcAddress(this.engine.config.home);
    if (process.platform !== "win32") {
      const directory = dirname(address);
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      chmodSync(directory, 0o700);
      // A socket left by a crashed daemon would make listen() fail with
      // EADDRINUSE. Unlink only the socket path, never a directory.
      rmSync(address, { force: true });
    }

    await new Promise<void>((resolveListen, rejectListen) => {
      const onError = (error: NodeJS.ErrnoException): void => {
        this.server.off("listening", onListening);
        rejectListen(
          error.code === "EADDRINUSE"
            ? new ChronosError("CONFLICT", `IPC address ${address} is already in use`, {
                details: { address },
              })
            : error,
        );
      };
      const onListening = (): void => {
        this.server.off("error", onError);
        resolveListen();
      };
      this.server.once("error", onError);
      this.server.once("listening", onListening);
      this.server.listen(address);
    });

    this.addressValue = address;
    this.started = true;

    if (process.platform !== "win32") {
      try {
        chmodSync(address, 0o600);
      } catch (error) {
        await this.stop().catch(() => {});
        throw new ChronosError("INTERNAL", `cannot restrict IPC socket ${address} to 0600`, {
          cause: error,
        });
      }
    }

    return address;
  }

  public async stop(): Promise<void> {
    if (!this.started) return;
    this.started = false;

    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    this.buffers.clear();
    this.queues.clear();

    await new Promise<void>((resolveClose) => {
      this.server.close(() => resolveClose());
    });

    if (process.platform !== "win32" && this.addressValue !== null) {
      rmSync(this.addressValue, { force: true });
    }
    this.addressValue = null;
  }

  private context(): ToolContext {
    return {
      engine: this.engine,
      surface: this.surface,
      tier: this.tier,
      daemon: { version: this.version, pid: this.pid },
    };
  }

  private accept(socket: Socket): void {
    this.sockets.add(socket);
    this.buffers.set(socket, Buffer.alloc(0));
    socket.setNoDelay(true);
    socket.on("close", () => {
      this.sockets.delete(socket);
      this.buffers.delete(socket);
      this.queues.delete(socket);
    });
    socket.on("error", () => {
      // A reset client is not a daemon error; the close handler cleans up.
    });
    socket.on("data", (chunk: Buffer) => this.consume(socket, chunk));
  }

  private consume(socket: Socket, chunk: Buffer): void {
    const previous = this.buffers.get(socket) ?? Buffer.alloc(0);
    let buffer = previous.length === 0 ? chunk : Buffer.concat([previous, chunk]);

    let newline = buffer.indexOf(0x0a);
    while (newline !== -1) {
      const frame = buffer.subarray(0, newline);
      buffer = buffer.subarray(newline + 1);
      if (frame.length > this.maxFrameBytes) {
        this.rejectOversized(socket, frame.length);
        return;
      }
      const text = frame.toString("utf8").replace(/\r$/u, "");
      if (text.trim().length > 0) this.enqueue(socket, text);
      newline = buffer.indexOf(0x0a);
    }

    if (buffer.length > this.maxFrameBytes) {
      this.rejectOversized(socket, buffer.length);
      return;
    }
    this.buffers.set(socket, buffer);
  }

  private rejectOversized(socket: Socket, bytes: number): void {
    this.write(socket, {
      id: null,
      ok: false,
      error: toToolErrorBody(
        new ChronosError("BUDGET_EXCEEDED", `IPC frame exceeds ${this.maxFrameBytes} bytes`, {
          details: { bytes, max_bytes: this.maxFrameBytes },
        }),
      ),
    });
    this.buffers.delete(socket);
    socket.end();
  }

  /**
   * Frames on one connection are processed in order. Responses on different
   * connections are naturally concurrent; the engine's write mutex serializes
   * state changes.
   */
  private enqueue(socket: Socket, text: string): void {
    const previous = this.queues.get(socket) ?? Promise.resolve();
    const next = previous
      .then(() => this.handleLine(socket, text))
      .catch(() => {
        // handleLine writes domain errors; an unexpected throw is a framing bug.
      });
    this.queues.set(socket, next);
  }

  private async handleLine(socket: Socket, text: string): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      this.write(socket, {
        id: null,
        ok: false,
        error: toToolErrorBody(new ChronosError("INVALID_REQUEST", "IPC frame is not valid JSON")),
      });
      return;
    }

    if (!isRecord(parsed)) {
      this.write(socket, {
        id: null,
        ok: false,
        error: toToolErrorBody(
          new ChronosError("INVALID_REQUEST", "IPC frame must be a JSON object"),
        ),
      });
      return;
    }

    const rawId = parsed.id;
    const id =
      typeof rawId === "string" || (typeof rawId === "number" && Number.isFinite(rawId))
        ? rawId
        : null;

    if (id === null) {
      this.write(socket, {
        id: null,
        ok: false,
        error: toToolErrorBody(
          new ChronosError("INVALID_REQUEST", "IPC request id must be a string or number"),
        ),
      });
      return;
    }

    const tool = parsed.tool;
    if (typeof tool !== "string" || tool.length === 0) {
      this.write(socket, {
        id,
        ok: false,
        error: toToolErrorBody(
          new ChronosError("INVALID_REQUEST", "IPC request tool must be a non-empty string"),
        ),
      });
      return;
    }

    const params = parsed.params === undefined ? {} : parsed.params;
    try {
      const result = await dispatchTool(tool, params, this.context());
      this.write(socket, { id, ok: true, result });
    } catch (error) {
      this.write(socket, { id, ok: false, error: toToolErrorBody(error) });
    }
  }

  private write(socket: Socket, response: IpcResponse): void {
    if (socket.destroyed) return;
    socket.write(`${JSON.stringify(response)}\n`);
  }
}
