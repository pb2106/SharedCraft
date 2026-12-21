import crypto from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import {
  APP_VERSION_HEADER,
  MIN_APP_VERSION,
  type CommitRequest,
  type CommitResponse,
  type DriveTokenPurpose,
  type DriveTokenResponse,
  type IssueTicketResponse,
  type JoinResponse,
  type Lock,
  type RedeemTicketResponse,
  type ReleaseResponse,
} from "@sharedcraft/shared";
import { resumableDownload, resumableUpload, type TransferProgress } from "../storage/drive-client";
import { installWorldBundleFromZip, zipWorldBundle } from "../storage/world-bundle";
import { writeEulaFile, writeServerProperties } from "./config";
import { ensureJavaRuntime } from "./java";
import { MinecraftServerRunner, type ParsedLogEvent } from "./runner";
import type { ServerTypeAdapter } from "./types";
import { VanillaServerAdapter } from "./vanilla";

export interface CoordinatorClient {
  join(address?: string): Promise<JoinResponse>;
  getDriveToken(purpose: DriveTokenPurpose, epoch?: number): Promise<DriveTokenResponse>;
  commit(payload: CommitRequest): Promise<CommitResponse>;
  release(epoch: number): Promise<ReleaseResponse>;
  issueTicket?: () => Promise<IssueTicketResponse>;
  redeemTicket?: (ticket: string, epoch: number) => Promise<RedeemTicketResponse>;
}

export function createHttpCoordinatorClient(options: {
  baseUrl: string;
  token: string;
  appVersion?: string;
  fetchImpl?: typeof fetch;
}): CoordinatorClient & Required<Pick<CoordinatorClient, "issueTicket" | "redeemTicket">> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const baseUrl = options.baseUrl.replace(/\/+$/, "");
  const appVersion = options.appVersion ?? MIN_APP_VERSION;

  async function postJson<T>(endpoint: string, body: unknown): Promise<T> {
    const res = await fetchImpl(`${baseUrl}${endpoint}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${options.token}`,
        [APP_VERSION_HEADER]: appVersion,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    const data = (await res.json().catch(() => ({}))) as T & { error?: string; code?: string };
    if (!res.ok) {
      throw new Error(data.error ?? `Coordinator request ${endpoint} failed (${res.status})`);
    }
    return data;
  }

  return {
    join(address?: string) {
      return postJson<JoinResponse>("/api/join", address ? { address } : {});
    },
    getDriveToken(purpose: DriveTokenPurpose, epoch?: number) {
      return postJson<DriveTokenResponse>(
        "/api/drive/token",
        epoch !== undefined ? { purpose, epoch } : { purpose }
      );
    },
    commit(payload: CommitRequest) {
      return postJson<CommitResponse>("/api/commit", payload);
    },
    release(epoch: number) {
      return postJson<ReleaseResponse>("/api/release", { epoch });
    },
    issueTicket() {
      return postJson<IssueTicketResponse>("/api/tickets", {});
    },
    redeemTicket(ticket: string, epoch: number) {
      return postJson<RedeemTicketResponse>("/api/tickets/redeem", { ticket, epoch });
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
  levelName?: string;
  customProperties?: Record<string, string>;
  memoryMinMb?: number;
  memoryMaxMb?: number;
  driveUploadBaseUrl?: string;
  driveApiBaseUrl?: string;
  fetchImpl?: typeof fetch;
  /**
   * Optional override for testing the full Start/Stop lifecycle with a custom command instead of JVM.
   */
  spawnCommandOverride?: { command: string; args: string[] };
  onLog?: (event: { stream: "stdout" | "stderr" } & ParsedLogEvent) => void;
  onProgress?: (stage: "download" | "upload", progress: TransferProgress) => void;
}

export interface StartSessionResult {
  role: "host" | "guest";
  lock: Lock | null;
  baseVersion: number;
}

export interface StopSessionResult {
  committedVersion: number;
  fileId: string;
  sha256: string;
  size: number;
}

export class HostSessionManager {
  private readonly runner = new MinecraftServerRunner();
  private activeEpoch: number | null = null;
  private baseVersion = 0;

  constructor(private readonly options: HostSessionOptions) {
    if (options.onLog) {
      this.runner.on("log", options.onLog);
    }
  }

  getRunner(): MinecraftServerRunner {
    return this.runner;
  }

  getActiveEpoch(): number | null {
    return this.activeEpoch;
  }

  getBaseVersion(): number {
    return this.baseVersion;
  }

  /**
   * Start flow: EULA check -> join -> pull latest world (if any) -> prepare jar & Java -> run server.
   */
  async startSession(): Promise<StartSessionResult> {
    if (!this.options.eulaAccepted) {
      throw new Error(
        "EULA_NOT_ACCEPTED: You must accept the Mojang Minecraft EULA in the UI before hosting."
      );
    }

    // 1. Join (acquire host lock or discover existing host)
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

    try {
      const levelName = this.options.levelName ?? "world";

      // 2. Pull latest world from Google Drive if one exists
      if (joinRes.latest) {
        const dlToken = await this.options.coordinator.getDriveToken("download");
        await fsp.mkdir(this.options.tempDir, { recursive: true });
        const tempZip = path.join(
          this.options.tempDir,
          `pull-v${joinRes.latest.version}-${crypto.randomBytes(4).toString("hex")}.zip.part`
        );
        try {
          await resumableDownload({
            fileId: joinRes.latest.fileId,
            destPath: tempZip,
            accessToken: dlToken.accessToken,
            expectedSha256: joinRes.latest.sha256,
            expectedSize: joinRes.latest.size,
            apiBaseUrl: this.options.driveApiBaseUrl,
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

      // 3. Write EULA and enforced server.properties
      await writeEulaFile(this.options.serverDir, this.options.eulaAccepted);
      await writeServerProperties(this.options.serverDir, {
        levelName,
        customProperties: this.options.customProperties,
      });

      // 4. Prepare server jar & Java runtime, then launch
      let command: string;
      let args: string[];

      if (this.options.spawnCommandOverride) {
        command = this.options.spawnCommandOverride.command;
        args = this.options.spawnCommandOverride.args;
      } else {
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
        command = java.javaBin;
        args = [`-Xms${minMb}M`, `-Xmx${maxMb}M`, ...prepared.launchArgs];
      }

      await this.runner.start({
        command,
        args,
        cwd: this.options.serverDir,
      });

      return {
        role: "host",
        lock: joinRes.lock,
        baseVersion: this.baseVersion,
      };
    } catch (err) {
      // If startup failed after acquiring the lock, release the lock so another friend can host
      const epochToRelease = this.activeEpoch;
      this.activeEpoch = null;
      if (epochToRelease !== null) {
        await this.options.coordinator.release(epochToRelease).catch(() => {});
      }
      throw err;
    }
  }

  /**
   * Stop flow: send `stop` -> wait for exit -> zip all world folders -> upload -> commit -> release.
   */
  async stopSession(): Promise<StopSessionResult> {
    if (this.activeEpoch === null) {
      throw new Error("No active host session to stop");
    }
    const epoch = this.activeEpoch;
    const levelName = this.options.levelName ?? "world";

    // 1. Stop server and wait for clean process exit
    await this.runner.stop();

    // 2. Zip all world folders (excluding session.lock)
    await fsp.mkdir(this.options.tempDir, { recursive: true });
    const zipPath = path.join(
      this.options.tempDir,
      `push-v${this.baseVersion + 1}-${crypto.randomBytes(4).toString("hex")}.zip`
    );

    try {
      const bundle = await zipWorldBundle(this.options.serverDir, zipPath, levelName);

      // 3. Get short-lived Drive upload token bound to our active epoch
      const upToken = await this.options.coordinator.getDriveToken("upload", epoch);

      // 4. Resumable upload to Google Drive
      const uploaded = await resumableUpload({
        zipPath: bundle.zipPath,
        fileName: `sharedcraft-v${this.baseVersion + 1}-${Date.now()}.zip`,
        folderId: upToken.folderId,
        accessToken: upToken.accessToken,
        expectedSha256: bundle.sha256,
        uploadBaseUrl: this.options.driveUploadBaseUrl,
        onProgress: (p) => this.options.onProgress?.("upload", p),
        fetchImpl: this.options.fetchImpl,
      });

      // 5. Commit new version to coordinator
      const committed = await this.options.coordinator.commit({
        epoch,
        parent: this.baseVersion,
        fileId: uploaded.fileId,
        sha256: uploaded.sha256,
        size: uploaded.size,
      });

      this.baseVersion = committed.version;

      // 6. Release host lock
      await this.options.coordinator.release(epoch);
      this.activeEpoch = null;

      return {
        committedVersion: committed.version,
        fileId: uploaded.fileId,
        sha256: uploaded.sha256,
        size: uploaded.size,
      };
    } finally {
      await fsp.rm(zipPath, { force: true }).catch(() => {});
    }
  }
}
