import crypto from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import type { HistoryEntry, StatusResponse } from "@sharedcraft/shared";
import type { LocalStateStore } from "../server/local-state.js";
import type { CoordinatorClient } from "../server/session.js";
import type { TransferProgress } from "./drive-client.js";
import { downloadWorldArchive } from "./s3-client.js";
import { discoverWorldFolders, installWorldBundleFromZip } from "./world-bundle.js";

export interface GuestMirrorSyncOptions {
  coordinator: CoordinatorClient;
  stateStore: LocalStateStore;
  serverDir: string;
  backupsDir: string;
  tempDir: string;
  levelName?: string;
  pollIntervalMs?: number;
  isHosting: () => boolean;
  driveApiBaseUrl?: string;
  fetchImpl?: typeof fetch;
  onSyncStart?: (version: number) => void;
  onSyncComplete?: (version: number, backupPath: string | null) => void;
  onProgress?: (progress: TransferProgress) => void;
  onError?: (err: Error) => void;
}

export interface MirrorSyncResult {
  synced: boolean;
  version: number;
  reason?: string;
  backupPath?: string | null;
}

/**
 * Keeps a guest PC's local `serverDir` synchronized with the hosted world in the background
 * whenever the host publishes a new checkpoint or commits on stop.
 *
 * Safety invariants:
 * - NEVER modifies `serverDir` while this PC is hosting (`isHosting() === true`).
 * - NEVER overwrites local files without verifying SHA-256 and backing up the previous world first.
 * - NEVER overwrites if `localState.unsyncedChanges === true` (protects unpushed local work).
 */
export class GuestWorldMirrorSyncer {
  private timer: NodeJS.Timeout | null = null;
  private inFlight = false;
  private stopped = false;

  constructor(private readonly options: GuestMirrorSyncOptions) {}

  start(): void {
    if (this.timer) return;
    this.stopped = false;
    const interval = this.options.pollIntervalMs ?? 30_000;
    // Kick off an immediate check, then poll periodically
    void this.syncOnce().catch((err) => {
      this.options.onError?.(err instanceof Error ? err : new Error(String(err)));
    });
    this.timer = setInterval(() => {
      if (this.stopped) return;
      void this.syncOnce().catch((err) => {
        this.options.onError?.(err instanceof Error ? err : new Error(String(err)));
      });
    }, interval);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async syncOnce(preloadedStatus?: StatusResponse): Promise<MirrorSyncResult> {
    if (this.options.isHosting()) {
      return { synced: false, version: 0, reason: "currently_hosting" };
    }
    if (this.inFlight) {
      return { synced: false, version: 0, reason: "sync_in_progress" };
    }
    if (!this.options.coordinator.status && !preloadedStatus) {
      return { synced: false, version: 0, reason: "status_unavailable" };
    }

    this.inFlight = true;
    try {
      const status = preloadedStatus ?? (await this.options.coordinator.status!());
      const latest: HistoryEntry | null = status.latest;
      if (!latest) {
        return { synced: false, version: 0, reason: "no_remote_world" };
      }

      const localState = await this.options.stateStore.read();
      if (localState.unsyncedChanges) {
        return { synced: false, version: localState.baseVersion, reason: "local_unsynced_changes" };
      }

      const levelName = this.options.levelName ?? "world";
      const hasLocalWorld = discoverWorldFolders(this.options.serverDir, levelName).length > 0;
      if (localState.baseVersion === latest.version && hasLocalWorld) {
        return { synced: false, version: latest.version, reason: "already_up_to_date" };
      }

      // Re-check before mutating disk in case this PC became host mid-request
      if (this.options.isHosting() || this.stopped) {
        return { synced: false, version: localState.baseVersion, reason: "aborted" };
      }

      this.options.onSyncStart?.(latest.version);
      await fsp.mkdir(this.options.tempDir, { recursive: true });
      const tempZip = path.join(
        this.options.tempDir,
        `mirror-v${latest.version}-${crypto.randomBytes(4).toString("hex")}.zip.part`
      );

      try {
        await downloadWorldArchive({
          coordinator: this.options.coordinator,
          fileId: latest.fileId,
          destPath: tempZip,
          expectedSha256: latest.sha256,
          expectedSize: latest.size,
          driveApiBaseUrl: this.options.driveApiBaseUrl,
          fetchImpl: this.options.fetchImpl,
          onProgress: this.options.onProgress,
        });

        if (this.options.isHosting()) {
          return { synced: false, version: localState.baseVersion, reason: "became_host" };
        }

        const installed = await installWorldBundleFromZip({
          zipPath: tempZip,
          expectedSha256: latest.sha256,
          serverDir: this.options.serverDir,
          backupsDir: this.options.backupsDir,
          tempRootDir: this.options.tempDir,
          levelName,
        });

        await this.options.stateStore.patch({
          baseVersion: latest.version,
          unsyncedChanges: false,
          serverDir: this.options.serverDir,
        });

        this.options.onSyncComplete?.(latest.version, installed.backupPath);
        return {
          synced: true,
          version: latest.version,
          backupPath: installed.backupPath,
        };
      } finally {
        await fsp.rm(tempZip, { force: true }).catch(() => {});
      }
    } finally {
      this.inFlight = false;
    }
  }
}
