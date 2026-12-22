import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import readline from "node:readline";

export type ServerState = "stopped" | "starting" | "running" | "stopping" | "crashed";

export interface ServerRunnerOptions {
  command: string;
  args: string[];
  cwd: string;
  startupTimeoutMs?: number;
  stopTimeoutMs?: number;
}

const READY_REGEX = /Done \([0-9.]+s\)! For help, type "help"/;
const SAVED_REGEX = /Saved the game|Saved the world/i;
const FATAL_PATTERNS: Array<{ regex: RegExp; code: string }> = [
  { regex: /FAILED TO BIND TO PORT/i, code: "PORT_IN_USE" },
  { regex: /You need to agree to the EULA/i, code: "EULA_REQUIRED" },
  { regex: /UnsupportedClassVersionError/i, code: "WRONG_JAVA_VERSION" },
  { regex: /OutOfMemoryError/i, code: "OUT_OF_MEMORY" },
];

export interface ParsedLogEvent {
  type: "ready" | "saved" | "fatal" | "error" | "log";
  line: string;
  code?: string;
}

export function parseServerLogLine(line: string): ParsedLogEvent {
  if (READY_REGEX.test(line)) {
    return { type: "ready", line };
  }
  if (SAVED_REGEX.test(line)) {
    return { type: "saved", line };
  }
  for (const pattern of FATAL_PATTERNS) {
    if (pattern.regex.test(line)) {
      return { type: "fatal", line, code: pattern.code };
    }
  }
  if (/\[[^\]]+\/(?:ERROR|FATAL)\]/i.test(line) || /\bException\b/.test(line)) {
    return { type: "error", line };
  }
  return { type: "log", line };
}

export class MinecraftServerRunner extends EventEmitter {
  private child: ChildProcessWithoutNullStreams | null = null;
  private state: ServerState = "stopped";
  private lastFatalError: string | null = null;

  getState(): ServerState {
    return this.state;
  }

  getPid(): number | null {
    return this.child?.pid ?? null;
  }

  async start(options: ServerRunnerOptions): Promise<void> {
    if (this.child && (this.state === "starting" || this.state === "running")) {
      throw new Error("Server is already running");
    }

    this.state = "starting";
    this.lastFatalError = null;
    const startupTimeoutMs = options.startupTimeoutMs ?? 180_000;

    const child = spawn(options.command, options.args, {
      cwd: options.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.child = child;

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const recentLines: string[] = [];
      const causeLines: string[] = [];
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          this.killProcess(child);
          reject(new Error(`Minecraft server did not become ready within ${startupTimeoutMs}ms`));
        }
      }, startupTimeoutMs);

      const finishResolve = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.state = "running";
        this.emit("ready");
        resolve();
      };

      const finishReject = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      };

      const handleLine = (line: string, stream: "stdout" | "stderr") => {
        const trimmed = line.trim();
        if (trimmed) {
          recentLines.push(trimmed);
          if (recentLines.length > 10) recentLines.shift();
          if (/Caused by:|MixinApplyError|InvalidInjectionException|Missing or unsupported mandatory dependencies/i.test(trimmed)) {
            causeLines.push(trimmed);
            if (causeLines.length > 4) causeLines.shift();
          }
        }
        const parsed = parseServerLogLine(line);
        this.emit("log", { stream, ...parsed });

        if (parsed.type === "ready") {
          finishResolve();
        } else if (parsed.type === "saved") {
          this.emit("saved", line);
        } else if (parsed.type === "fatal") {
          this.lastFatalError = `${parsed.code}: ${line}`;
          this.emit("fatal", parsed);
        } else if (parsed.type === "error") {
          this.emit("error-line", line);
        }
      };

      readline.createInterface({ input: child.stdout }).on("line", (line) => handleLine(line, "stdout"));
      readline.createInterface({ input: child.stderr }).on("line", (line) => handleLine(line, "stderr"));

      child.on("error", (err) => {
        this.state = "crashed";
        this.child = null;
        finishReject(err);
      });

      child.on("exit", (code, signal) => {
        const wasStopping = this.state === "stopping";
        this.child = null;
        this.state = wasStopping || code === 0 ? "stopped" : "crashed";
        this.emit("exit", { code, signal, expected: wasStopping });

        if (!settled) {
          const causes = causeLines.length > 0 ? `\nCause:\n${causeLines.join("\n")}` : "";
          const tail = recentLines.length > 0 ? `\nLast server output:\n${recentLines.slice(-6).join("\n")}` : "";
          finishReject(
            new Error(
              this.lastFatalError ??
                `Minecraft server exited before becoming ready (code=${code}, signal=${signal})${causes}${tail}`
            )
          );
        }
      });
    });
  }

  sendCommand(command: string): void {
    if (!this.child || !this.child.stdin.writable) {
      throw new Error("Cannot send command: server process stdin is not writable");
    }
    this.child.stdin.write(`${command.trim()}\n`);
  }

  async stop(timeoutMs = 30_000): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
    const child = this.child;
    if (!child) {
      this.state = "stopped";
      return { code: 0, signal: null };
    }

    this.state = "stopping";

    return await new Promise((resolve) => {
      let resolved = false;
      const done = (code: number | null, signal: NodeJS.Signals | null) => {
        if (resolved) return;
        resolved = true;
        clearTimeout(killTimer);
        resolve({ code, signal });
      };

      child.once("exit", (code, signal) => done(code, signal));

      const killTimer = setTimeout(() => {
        this.killProcess(child);
      }, timeoutMs);

      try {
        this.sendCommand("stop");
      } catch {
        this.killProcess(child);
      }
    });
  }

  private killProcess(child: ChildProcessWithoutNullStreams): void {
    try {
      child.kill("SIGTERM");
    } catch {
      // ignore
    }
    setTimeout(() => {
      try {
        if (!child.killed) child.kill("SIGKILL");
      } catch {
        // ignore
      }
    }, 5000).unref();
  }
}
