import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface PlayitAgentStatus {
  installed: boolean;
  binaryPath: string | null;
  running: boolean;
  pid: number | null;
  detectedAddress: string | null;
  claimUrl: string | null;
}

const ADDRESS_REGEX = /\b([a-z0-9-]+\.(?:gl\.joinmc\.link|at\.ply\.gg|joinmc\.link)(?::\d{1,5})?)\b/i;
const CLAIM_URL_REGEX = /(https:\/\/playit\.gg\/claim\/[a-zA-Z0-9_-]+)/i;

/**
 * Searches PATH and common OS installation directories for an installed `playit` binary.
 */
export function findPlayitBinary(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env
): string | null {
  const exeNames = platform === "win32" ? ["playit.exe", "playit-windows-x86_64.exe"] : ["playit"];
  const candidates: string[] = [];

  // 1. Check PATH
  const pathEnv = env.PATH ?? env.Path ?? "";
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    for (const name of exeNames) {
      candidates.push(path.join(dir, name));
    }
  }

  // 2. Check common install locations per OS
  const home = os.homedir();
  if (platform === "win32") {
    const programFiles = env.ProgramFiles ?? "C:\\Program Files";
    const localAppData = env.LOCALAPPDATA ?? path.join(home, "AppData", "Local");
    candidates.push(
      path.join(programFiles, "playit_gg", "bin", "playit.exe"),
      path.join(programFiles, "playit", "playit.exe"),
      path.join(localAppData, "playit_gg", "playit.exe"),
      path.join(localAppData, "Programs", "playit", "playit.exe")
    );
  } else if (platform === "darwin") {
    candidates.push(
      "/opt/homebrew/bin/playit",
      "/usr/local/bin/playit",
      "/Applications/playit.app/Contents/MacOS/playit",
      path.join(home, ".local", "bin", "playit")
    );
  } else {
    candidates.push(
      "/usr/bin/playit",
      "/usr/local/bin/playit",
      "/snap/bin/playit",
      path.join(home, ".local", "bin", "playit")
    );
  }

  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // Ignore permission errors on inaccessible dirs
    }
  }
  return null;
}

export function parsePlayitOutputLine(line: string): {
  address?: string;
  claimUrl?: string;
} {
  const result: { address?: string; claimUrl?: string } = {};
  const addrMatch = ADDRESS_REGEX.exec(line);
  if (addrMatch?.[1]) {
    result.address = addrMatch[1].toLowerCase();
  }
  const claimMatch = CLAIM_URL_REGEX.exec(line);
  if (claimMatch?.[1]) {
    result.claimUrl = claimMatch[1];
  }
  return result;
}

export interface PlayitProcessManagerOptions {
  binaryPathOverride?: string;
  argsOverride?: string[];
  onLog?: (line: string) => void;
  onAddressDetected?: (address: string) => void;
  onClaimUrlDetected?: (url: string) => void;
  onExit?: (code: number | null) => void;
}

/**
 * Manages launching, monitoring, and cleanly stopping the user's locally installed `playit` agent
 * so hosts don't need to open a separate terminal every time they play.
 */
export class PlayitProcessManager {
  private child: ChildProcess | null = null;
  private detectedAddress: string | null = null;
  private claimUrl: string | null = null;
  private cachedBinaryPath: string | null = null;

  constructor(private readonly options: PlayitProcessManagerOptions = {}) {}

  resolveBinary(): string | null {
    if (this.options.binaryPathOverride) return this.options.binaryPathOverride;
    this.cachedBinaryPath = findPlayitBinary();
    return this.cachedBinaryPath;
  }

  getStatus(): PlayitAgentStatus {
    const binaryPath = this.cachedBinaryPath ?? this.resolveBinary();
    return {
      installed: Boolean(binaryPath),
      binaryPath,
      running: this.child !== null && !this.child.killed,
      pid: this.child?.pid ?? null,
      detectedAddress: this.detectedAddress,
      claimUrl: this.claimUrl,
    };
  }

  async start(): Promise<PlayitAgentStatus> {
    if (this.child && !this.child.killed) {
      return this.getStatus();
    }

    const binary = this.resolveBinary();
    if (!binary) {
      throw new Error(
        "playit agent not found on this PC. Install it from https://playit.gg/download first."
      );
    }

    const args = this.options.argsOverride ?? [];
    const child = spawn(binary, args, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    this.child = child;

    const handleChunk = (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      for (const rawLine of text.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        this.options.onLog?.(line);
        const parsed = parsePlayitOutputLine(line);
        if (parsed.address && parsed.address !== this.detectedAddress) {
          this.detectedAddress = parsed.address;
          this.options.onAddressDetected?.(parsed.address);
        }
        if (parsed.claimUrl && parsed.claimUrl !== this.claimUrl) {
          this.claimUrl = parsed.claimUrl;
          this.options.onClaimUrlDetected?.(parsed.claimUrl);
        }
      }
    };

    child.stdout?.on("data", handleChunk);
    child.stderr?.on("data", handleChunk);

    child.once("exit", (code) => {
      if (this.child === child) {
        this.child = null;
      }
      this.options.onExit?.(code);
    });

    child.once("error", (err) => {
      this.options.onLog?.(`playit process error: ${err.message}`);
      if (this.child === child) {
        this.child = null;
      }
    });

    return this.getStatus();
  }

  async stop(): Promise<void> {
    const child = this.child;
    if (!child) return;
    this.child = null;

    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        resolve();
      };

      const killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // already exited
        }
        done();
      }, 3000);

      child.once("exit", done);
      try {
        child.kill("SIGTERM");
      } catch {
        done();
      }
    });
  }
}
