import crypto from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import {
  APP_VERSION_HEADER,
  DEFAULT_CHECKPOINT_INTERVAL_SEC,
  HEARTBEAT_FAIL_STOP_MS,
  HEARTBEAT_INTERVAL_MS,
  MIN_APP_VERSION,
  type CommitRequest,
  type CommitResponse,
  type DriveTokenPurpose,
  type DriveTokenResponse,
  type HeartbeatResponse,
  type IssueTicketResponse,
  type JoinResponse,
  type Lock,
  type RedeemTicketResponse,
  type ReleaseReason,
  type ReleaseResponse,
  type Settings,
  type StatusResponse,
  type StorageTransferRequest,
  type StorageTransferResponse,
} from "@sharedcraft/shared";
import type { TransferProgress } from "../storage/drive-client.js";
import { downloadWorldArchive, uploadWorldArchive } from "../storage/s3-client.js";
import {
  discoverWorldFolders,
  installWorldBundleFromZip,
  zipWorldBundle,
} from "../storage/world-bundle.js";
import { runLiveCheckpoint, type CheckpointResult } from "./checkpoint.js";
import { writeEulaFile, writeServerProperties } from "./config.js";
import { HeartbeatMonitor, type HeartbeatLossReason } from "./heartbeat.js";
import { ensureJavaRuntime } from "./java.js";
import { LocalStateStore } from "./local-state.js";
import { recoverUnsyncedChanges, type RecoveryOutcome } from "./recovery.js";
import { MinecraftServerRunner, type ParsedLogEvent } from "./runner.js";
import type { ServerTypeAdapter } from "./types.js";
import { VanillaServerAdapter } from "./vanilla.js";
import { guardWorldVersionTransition } from "./version-guard.js";

export interface CoordinatorClient {
  status?: () => Promise<StatusResponse>;
  getSettings?: () => Promise<{ settings: Settings }>;
  join(address?: string): Promise<JoinResponse>;
  heartbeat?: (epoch: number) => Promise<HeartbeatResponse>;
  getDriveToken(purpose: DriveTokenPurpose, epoch?: number): Promise<DriveTokenResponse>;
  requestStorageTransfer?: (req: StorageTransferRequest) => Promise<StorageTransferResponse>;
  commit(payload: CommitRequest): Promise<CommitResponse>;
  release(epoch: number, reason?: ReleaseReason): Promise<ReleaseResponse>;
  issueTicket?: () => Promise<IssueTicketResponse>;
  redeemTicket?: (ticket: string, epoch: number) => Promise<RedeemTicketResponse>;
}

export function createHttpCoordinatorClient(options: {
  baseUrl: string;
  token: string;
  appVersion?: string;
  fetchImpl?: typeof fetch;
}): Required<CoordinatorClient> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const baseUrl = options.baseUrl.replace(/\/+$/, "");
  const appVersion = options.appVersion ?? MIN_APP_VERSION;

  async function requestJson<T>(method: "GET" | "POST", endpoint: string, body?: unknown): Promise<T> {
    let res: Response;
    try {
      res = await fetchImpl(`${baseUrl}${endpoint}`, {
        method,
        headers: {
          authorization: `Bearer ${options.token}`,
          [APP_VERSION_HEADER]: appVersion,
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(
        `Cannot reach Coordinator at ${baseUrl} (${msg}). Enter your deployed Vercel URL (or start \`pnpm dev:web\` locally) and click Save Settings.`
      );
    }
    const data = (await res.json().catch(() => ({}))) as T & { error?: string; code?: string };
    if (!res.ok) {
      throw new Error(data.error ?? `Coordinator request ${endpoint} failed (${res.status})`);
    }
    return data;
  }

  return {
    status() {
      return requestJson<StatusResponse>("GET", "/api/status");
    },
    getSettings() {
      return requestJson<{ settings: Settings }>("GET", "/api/settings");
    },
    join(address?: string) {
      return requestJson<JoinResponse>("POST", "/api/join", address ? { address } : {});
    },
    heartbeat(epoch: number) {
      return requestJson<HeartbeatResponse>("POST", "/api/heartbeat", { epoch });
    },
    getDriveToken(purpose: DriveTokenPurpose, epoch?: number) {
      return requestJson<DriveTokenResponse>(
        "POST",
        "/api/drive/token",
        epoch !== undefined ? { purpose, epoch } : { purpose }
      );
    },
    requestStorageTransfer(req: StorageTransferRequest) {
      return requestJson<StorageTransferResponse>("POST", "/api/storage/transfer", req);
    },
    commit(payload: CommitRequest) {
      return requestJson<CommitResponse>("POST", "/api/commit", payload);
    },
    release(epoch: number, reason: ReleaseReason = "end_session") {
      return requestJson<ReleaseResponse>("POST", "/api/release", { epoch, reason });
    },
    issueTicket() {
      return requestJson<IssueTicketResponse>("POST", "/api/tickets", {});
    },
    redeemTicket(ticket: string, epoch: number) {
      return requestJson<RedeemTicketResponse>("POST", "/api/tickets/redeem", { ticket, epoch });
    },
  };
}

export interface HostSessionOptions {
  coordinator: CoordinatorClient;
  adapter?: ServerTypeAdapter;
  mcVersion: string;
  hostAddress: string;
  eulaAccepted: boolean;
  serverDir: string;
  cacheDir: string;
  runtimesDir: string;
  backupsDir: string;
  tempDir: string;
  stateFilePath?: string;
  levelName?: string;
  customProperties?: Record<string, string>;
  memoryMinMb?: number;
  memoryMaxMb?: number;
  heartbeatIntervalMs?: number;
  heartbeatFailStopMs?: number;
  checkpointIntervalSec?: number;
  maxCrashRestarts?: number;
  driveUploadBaseUrl?: string;
  driveApiBaseUrl?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  spawnCommandOverride?: { command: string; args: string[] };
  onLog?: (event: { stream: "stdout" | "stderr" } & ParsedLogEvent) => void;
  onProgress?: (stage: "download" | "upload", progress: TransferProgress) => void;
  onLockLost?: (reason: HeartbeatLossReason, detail: string) => void;
  onCheckpoint?: (result: CheckpointResult) => void;
  onServerRestarted?: (attempt: number) => void;
  onCrashLimitReached?: (attempts: number) => void;
  onRecovery?: (outcome: RecoveryOutcome) => void;
}

export interface StartSessionResult {
  role: "host" | "guest";
  lock: Lock | null;
  baseVersion: number;
  recovery?: RecoveryOutcome;
}

export interface StopSessionResult {
  committedVersion: number;
  fileId: string;
  sha256: string;
  size: number;
  reason: ReleaseReason;
}

export class HostSessionManager {
  private readonly runner = new MinecraftServerRunner();
  private readonly stateStore: LocalStateStore;
  private heartbeatMonitor: HeartbeatMonitor | null = null;
  private checkpointTimer: NodeJS.Timeout | null = null;
  private checkpointInFlight = false;
  private activeEpoch: number | null = null;
  private baseVersion = 0;
  private launchSpec: { command: string; args: string[] } | null = null;
  private crashAttempts = 0;
  private intentionalStop = false;

  constructor(private readonly options: HostSessionOptions) {
    this.stateStore = new LocalStateStore(
      options.stateFilePath ?? path.join(path.dirname(options.serverDir), "local-state.json")
    );
    if (options.onLog) {
      this.runner.on("log", options.onLog);
    }
    this.runner.on("exit", (info: { code: number | null; signal: NodeJS.Signals | null; expected: boolean }) => {
      if (!info.expected && !this.intentionalStop && this.activeEpoch !== null) {
        void this.handleUnexpectedCrash();
      }
    });
  }

  getRunner(): MinecraftServerRunner {
    return this.runner;
  }

  getStateStore(): LocalStateStore {
    return this.stateStore;
  }

  getActiveEpoch(): number | null {
    return this.activeEpoch;
  }

  getBaseVersion(): number {
    return this.baseVersion;
  }

  getHeartbeatMonitor(): HeartbeatMonitor | null {
    return this.heartbeatMonitor;
  }

  /**
   * Start flow:
   * 1. EULA check -> join.
   * 2. If host: recover any local unsynced changes (upload if parent is still latest, else back up).
   * 3. Pull latest world from Drive if needed -> prepare jar & Java -> write config -> launch server.
   * 4. Persist local state (baseVersion, activePid, unsyncedChanges=true) & start heartbeat + checkpoint loops.
   */
  async startSession(): Promise<StartSessionResult> {
    if (!this.options.eulaAccepted) {
      throw new Error(
        "EULA_NOT_ACCEPTED: You must accept the Mojang Minecraft EULA in the UI before hosting."
      );
    }

    const joinRes = await this.options.coordinator.join(this.options.hostAddress);
    if (joinRes.role !== "host" || !joinRes.lock) {
      return {
        role: "guest",
        lock: joinRes.lock,
        baseVersion: joinRes.latest?.version ?? 0,
      };
    }

    this.activeEpoch = joinRes.lock.epoch;
    this.baseVersion = joinRes.latest?.version ?? 0;
    this.crashAttempts = 0;
    this.intentionalStop = false;

    try {
      const levelName = this.options.levelName ?? "world";

      // 2. Recover any local unsynced changes before pulling
      const recovery = await recoverUnsyncedChanges({
        stateStore: this.stateStore,
        coordinator: this.options.coordinator,
        epoch: this.activeEpoch,
        remoteLatestVersion: this.baseVersion,
        serverDir: this.options.serverDir,
        backupsDir: this.options.backupsDir,
        tempDir: this.options.tempDir,
        levelName,
        driveUploadBaseUrl: this.options.driveUploadBaseUrl,
        fetchImpl: this.options.fetchImpl,
        onProgress: (p) => this.options.onProgress?.("upload", p),
      });
      if (recovery.action !== "none") {
        this.options.onRecovery?.(recovery);
      }

      if (recovery.action === "uploaded") {
        // Our local files are already up to date with the newly committed version — no pull needed!
        this.baseVersion = recovery.committedVersion;
      } else if (joinRes.latest) {
        const localState = await this.stateStore.read();
        const hasLocalCopy =
          localState.baseVersion === joinRes.latest.version &&
          !localState.unsyncedChanges &&
          discoverWorldFolders(this.options.serverDir, levelName).length > 0;

        if (!hasLocalCopy) {
          // 3. Pull latest world from cloud storage (Google Drive, Cloudflare R2, or S3)
          await fsp.mkdir(this.options.tempDir, { recursive: true });
          const tempZip = path.join(
            this.options.tempDir,
            `pull-v${joinRes.latest.version}-${crypto.randomBytes(4).toString("hex")}.zip.part`
          );
          try {
            await downloadWorldArchive({
              coordinator: this.options.coordinator,
              fileId: joinRes.latest.fileId,
              destPath: tempZip,
              expectedSha256: joinRes.latest.sha256,
              expectedSize: joinRes.latest.size,
              driveApiBaseUrl: this.options.driveApiBaseUrl,
              onProgress: (p) => this.options.onProgress?.("download", p),
              fetchImpl: this.options.fetchImpl,
            });
            await installWorldBundleFromZip({
              zipPath: tempZip,
              expectedSha256: joinRes.latest.sha256,
              serverDir: this.options.serverDir,
              backupsDir: this.options.backupsDir,
              tempRootDir: this.options.tempDir,
              levelName,
            });
          } finally {
            await fsp.rm(tempZip, { force: true }).catch(() => {});
          }
        }
      }

      // 3b. Block accidental world downgrades and back up before version upgrades
      await guardWorldVersionTransition({
        serverDir: this.options.serverDir,
        levelName,
        targetMcVersion: this.options.mcVersion,
        backupsDir: this.options.backupsDir,
      });

      // 3c. Clean stale legacy `world/players` directory on classic 1.x worlds so Minecraft's
      // OldUsersConverter does not abort server startup ("DETECTED OLD PLAYER DIRECTORY IN THE WORLD SAVE")
      const mcMajor = Number.parseInt(this.options.mcVersion.split(".")[0] ?? "1", 10);
      if (mcMajor === 1) {
        const worldDir = path.join(this.options.serverDir, levelName);
        const legacyPlayersDir = path.join(worldDir, "players");
        const modernDimsDir = path.join(worldDir, "dimensions");
        try {
          const hasLegacyPlayers = await fsp.stat(legacyPlayersDir).then((s) => s.isDirectory(), () => false);
          const hasModernDims = await fsp.stat(modernDimsDir).then((s) => s.isDirectory(), () => false);
          if (hasLegacyPlayers && !hasModernDims) {
            await fsp.rm(legacyPlayersDir, { recursive: true, force: true });
          }
        } catch {
          // ignore
        }
      }

      // 4. Write EULA & enforced server.properties
      await writeEulaFile(this.options.serverDir, this.options.eulaAccepted);
      await writeServerProperties(this.options.serverDir, {
        levelName,
        customProperties: this.options.customProperties,
      });

      // 5. Resolve launch command & start server
      this.launchSpec = await this.resolveLaunchSpec();
      await this.runner.start({
        command: this.launchSpec.command,
        args: this.launchSpec.args,
        cwd: this.options.serverDir,
      });

      // 6. Persist active local state (unsyncedChanges=true while server is live)
      await this.stateStore.write({
        baseVersion: this.baseVersion,
        unsyncedChanges: true,
        activePid: this.runner.getPid(),
        activeEpoch: this.activeEpoch,
        serverDir: this.options.serverDir,
        updatedAt: new Date().toISOString(),
      });

      // 7. Start heartbeat monitor & live checkpoint loop
      this.startBackgroundLoops();

      return {
        role: "host",
        lock: joinRes.lock,
        baseVersion: this.baseVersion,
        recovery,
      };
    } catch (err) {
      this.stopBackgroundLoops();
      const epochToRelease = this.activeEpoch;
      this.activeEpoch = null;
      if (epochToRelease !== null) {
        await this.options.coordinator.release(epochToRelease, "end_session").catch(() => {});
      }
      throw err;
    }
  }

  async runCheckpointNow(): Promise<CheckpointResult> {
    if (this.activeEpoch === null) {
      throw new Error("Cannot run checkpoint: no active host session");
    }
    if (this.checkpointInFlight) {
      throw new Error("A checkpoint is already in progress");
    }
    this.checkpointInFlight = true;
    try {
      const result = await runLiveCheckpoint({
        runner: this.runner,
        coordinator: this.options.coordinator,
        epoch: this.activeEpoch,
        baseVersion: this.baseVersion,
        serverDir: this.options.serverDir,
        tempDir: this.options.tempDir,
        levelName: this.options.levelName,
        driveUploadBaseUrl: this.options.driveUploadBaseUrl,
        fetchImpl: this.options.fetchImpl,
        onProgress: (p) => this.options.onProgress?.("upload", p),
      });
      this.baseVersion = result.committedVersion;
      await this.stateStore.patch({ baseVersion: this.baseVersion });
      this.options.onCheckpoint?.(result);
      return result;
    } finally {
      this.checkpointInFlight = false;
    }
  }

  /**
   * Stop flow: stop loops -> stop MC server -> wait for exit -> zip -> upload -> commit -> release.
   * Supports two stop choices: `"handover"` (can-host friends race to take over) or `"end_session"`.
   */
  async stopSession(reason: ReleaseReason = "end_session"): Promise<StopSessionResult> {
    if (this.activeEpoch === null) {
      throw new Error("No active host session to stop");
    }
    const epoch = this.activeEpoch;
    const levelName = this.options.levelName ?? "world";
    this.intentionalStop = true;
    this.stopBackgroundLoops();

    await this.runner.stop();
    await this.stateStore.patch({ activePid: null });

    await fsp.mkdir(this.options.tempDir, { recursive: true });
    const zipPath = path.join(
      this.options.tempDir,
      `push-v${this.baseVersion + 1}-${crypto.randomBytes(4).toString("hex")}.zip`
    );

    try {
      const bundle = await zipWorldBundle(this.options.serverDir, zipPath, levelName);
      const uploaded = await uploadWorldArchive({
        coordinator: this.options.coordinator,
        epoch,
        zipPath: bundle.zipPath,
        fileName: `sharedcraft-v${this.baseVersion + 1}-${Date.now()}.zip`,
        sha256: bundle.sha256,
        driveUploadBaseUrl: this.options.driveUploadBaseUrl,
        onProgress: (p) => this.options.onProgress?.("upload", p),
        fetchImpl: this.options.fetchImpl,
      });

      const committed = await this.options.coordinator.commit({
        epoch,
        parent: this.baseVersion,
        fileId: uploaded.fileId,
        sha256: uploaded.sha256,
        size: uploaded.size,
      });

      this.baseVersion = committed.version;
      await this.stateStore.patch({
        baseVersion: this.baseVersion,
        unsyncedChanges: false,
        activePid: null,
        activeEpoch: null,
      });

      await this.options.coordinator.release(epoch, reason);
      this.activeEpoch = null;

      return {
        committedVersion: committed.version,
        fileId: uploaded.fileId,
        sha256: uploaded.sha256,
        size: uploaded.size,
        reason,
      };
    } finally {
      await fsp.rm(zipPath, { force: true }).catch(() => {});
    }
  }

  private async resolveLaunchSpec(): Promise<{ command: string; args: string[] }> {
    if (this.options.spawnCommandOverride) {
      return this.options.spawnCommandOverride;
    }
    const adapter = this.options.adapter ?? new VanillaServerAdapter();
    const prepared = await adapter.prepareServer({
      serverDir: this.options.serverDir,
      cacheDir: this.options.cacheDir,
      mcVersion: this.options.mcVersion,
      fetchImpl: this.options.fetchImpl,
    });
    const java = await ensureJavaRuntime({
      requiredMajorVersion: prepared.javaMajorVersion,
      runtimesDir: this.options.runtimesDir,
      fetchImpl: this.options.fetchImpl,
    });
    const minMb = this.options.memoryMinMb ?? 1024;
    const maxMb = this.options.memoryMaxMb ?? 2048;
    return {
      command: java.javaBin,
      args: [`-Xms${minMb}M`, `-Xmx${maxMb}M`, ...prepared.launchArgs],
    };
  }

  private startBackgroundLoops(): void {
    this.stopBackgroundLoops();

    if (this.options.coordinator.heartbeat && this.activeEpoch !== null) {
      const sendHb = this.options.coordinator.heartbeat.bind(this.options.coordinator);
      this.heartbeatMonitor = new HeartbeatMonitor({
        epoch: this.activeEpoch,
        sendHeartbeat: sendHb,
        intervalMs: this.options.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS,
        failStopMs: this.options.heartbeatFailStopMs ?? HEARTBEAT_FAIL_STOP_MS,
        now: this.options.now,
        onLockLost: async (reason, detail) => {
          // Stop the server cleanly BEFORE lock expires and keep all changes locally!
          this.intentionalStop = true;
          this.stopBackgroundLoops();
          await this.runner.stop();
          this.activeEpoch = null;
          await this.stateStore.patch({
            activePid: null,
            activeEpoch: null,
            unsyncedChanges: true,
          });
          this.options.onLockLost?.(reason, detail);
        },
      });
      this.heartbeatMonitor.start();
    }

    const intervalSec = this.options.checkpointIntervalSec ?? DEFAULT_CHECKPOINT_INTERVAL_SEC;
    if (intervalSec > 0) {
      this.checkpointTimer = setInterval(() => {
        if (!this.checkpointInFlight && this.activeEpoch !== null && this.runner.getState() === "running") {
          void this.runCheckpointNow().catch(() => {
            // Transient checkpoint failure is non-fatal; local changes remain tracked
          });
        }
      }, intervalSec * 1000);
      this.checkpointTimer.unref?.();
    }
  }

  private stopBackgroundLoops(): void {
    if (this.heartbeatMonitor) {
      this.heartbeatMonitor.stop();
      this.heartbeatMonitor = null;
    }
    if (this.checkpointTimer) {
      clearInterval(this.checkpointTimer);
      this.checkpointTimer = null;
    }
  }

  private async handleUnexpectedCrash(): Promise<void> {
    const maxRestarts = this.options.maxCrashRestarts ?? 3;
    this.crashAttempts++;
    await this.stateStore.patch({ activePid: null, unsyncedChanges: true });

    if (this.crashAttempts <= maxRestarts && this.launchSpec && this.activeEpoch !== null) {
      try {
        await this.runner.start({
          command: this.launchSpec.command,
          args: this.launchSpec.args,
          cwd: this.options.serverDir,
        });
        await this.stateStore.patch({ activePid: this.runner.getPid(), unsyncedChanges: true });
        this.options.onServerRestarted?.(this.crashAttempts);
        return;
      } catch {
        // Fall through to retry or hit crash limit
        if (this.crashAttempts < maxRestarts) {
          void this.handleUnexpectedCrash();
          return;
        }
      }
    }

    // Reached 3-attempt restart limit -> keep local files intact and notify
    this.stopBackgroundLoops();
    this.options.onCrashLimitReached?.(this.crashAttempts);
  }
}
