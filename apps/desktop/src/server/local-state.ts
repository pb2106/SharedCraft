import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

export interface LocalHostState {
  baseVersion: number;
  unsyncedChanges: boolean;
  activePid: number | null;
  activeEpoch: number | null;
  serverDir: string | null;
  updatedAt: string;
}

const DEFAULT_STATE: LocalHostState = {
  baseVersion: 0,
  unsyncedChanges: false,
  activePid: null,
  activeEpoch: null,
  serverDir: null,
  updatedAt: new Date(0).toISOString(),
};

export class LocalStateStore {
  constructor(private readonly filePath: string) {}

  async read(): Promise<LocalHostState> {
    if (!fs.existsSync(this.filePath)) {
      return { ...DEFAULT_STATE };
    }
    try {
      const raw = await fsp.readFile(this.filePath, "utf8");
      return { ...DEFAULT_STATE, ...(JSON.parse(raw) as Partial<LocalHostState>) };
    } catch {
      return { ...DEFAULT_STATE };
    }
  }

  async write(state: LocalHostState): Promise<LocalHostState> {
    const next: LocalHostState = {
      ...state,
      updatedAt: new Date().toISOString(),
    };
    await fsp.mkdir(path.dirname(path.resolve(this.filePath)), { recursive: true });
    const temp = `${this.filePath}.tmp`;
    await fsp.writeFile(temp, JSON.stringify(next, null, 2) + "\n", "utf8");
    await fsp.rename(temp, this.filePath);
    return next;
  }

  async patch(partial: Partial<LocalHostState>): Promise<LocalHostState> {
    const cur = await this.read();
    return this.write({ ...cur, ...partial });
  }
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === "EPERM"; // Exists, owned by another user
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Finds and stops any orphaned Minecraft server process left behind after an app crash.
 * Marks `unsyncedChanges = true` and clears `activePid` so recovery can safely upload or back up.
 */
export async function reapOrphanedServer(
  store: LocalStateStore,
  options?: { graceMs?: number }
): Promise<{ foundOrphan: boolean; killedPid: number | null }> {
  const state = await store.read();
  const pid = state.activePid;
  if (!pid) {
    return { foundOrphan: false, killedPid: null };
  }

  const graceMs = options?.graceMs ?? 5000;
  let killed = false;

  if (isProcessAlive(pid)) {
    try {
      process.kill(pid, "SIGTERM");
      killed = true;
    } catch {
      // already exited
    }

    const deadline = Date.now() + graceMs;
    while (Date.now() < deadline && isProcessAlive(pid)) {
      await sleep(100);
    }

    if (isProcessAlive(pid)) {
      try {
        process.kill(pid, "SIGKILL");
        killed = true;
      } catch {
        // ignore
      }
      // Give OS a brief moment to reap SIGKILL
      const killDeadline = Date.now() + 1000;
      while (Date.now() < killDeadline && isProcessAlive(pid)) {
        await sleep(50);
      }
    }
  }

  await store.patch({
    activePid: null,
    activeEpoch: null,
    unsyncedChanges: true,
  });

  return { foundOrphan: true, killedPid: killed ? pid : null };
}
