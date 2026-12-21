import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { resumableUpload, type TransferProgress } from "../storage/drive-client.js";
import { discoverWorldFolders, zipWorldBundle } from "../storage/world-bundle.js";
import type { LocalStateStore } from "./local-state.js";
import type { CoordinatorClient } from "./session.js";

export type RecoveryOutcome =
  | { action: "none" }
  | { action: "uploaded"; committedVersion: number; fileId: string }
  | { action: "backed_up_conflict"; backupPath: string; localBaseVersion: number; remoteLatestVersion: number };

export interface RecoverUnsyncedOptions {
  stateStore: LocalStateStore;
  coordinator: CoordinatorClient;
  epoch: number;
  remoteLatestVersion: number;
  serverDir: string;
  backupsDir: string;
  tempDir: string;
  levelName?: string;
  driveUploadBaseUrl?: string;
  fetchImpl?: typeof fetch;
  onProgress?: (progress: TransferProgress) => void;
}

/**
 * Recovers local unsynced changes after a crash, network cut, or late return:
 * - If `localState.baseVersion === remoteLatestVersion` (our parent is STILL latest):
 *     zips, uploads, and commits our local changes cleanly as `baseVersion + 1`.
 * - Otherwise (another host took over and advanced the world while we were offline):
 *     NEVER overwrites Drive and NEVER deletes local work — copies our unsynced world
 *     into `backupsDir/unsynced-conflict-...` so the host can safely pull the newer version.
 */
export async function recoverUnsyncedChanges(
  options: RecoverUnsyncedOptions
): Promise<RecoveryOutcome> {
  const state = await options.stateStore.read();
  if (!state.unsyncedChanges) {
    return { action: "none" };
  }

  const levelName = options.levelName ?? "world";
  const folders = discoverWorldFolders(options.serverDir, levelName);
  if (folders.length === 0) {
    await options.stateStore.patch({ unsyncedChanges: false });
    return { action: "none" };
  }

  // Case 1: Parent is still latest -> safe to upload and commit!
  if (state.baseVersion === options.remoteLatestVersion) {
    await fsp.mkdir(options.tempDir, { recursive: true });
    const zipPath = path.join(
      options.tempDir,
      `recovery-v${state.baseVersion + 1}-${crypto.randomBytes(4).toString("hex")}.zip`
    );

    try {
      const bundle = await zipWorldBundle(options.serverDir, zipPath, levelName);
      const upToken = await options.coordinator.getDriveToken("upload", options.epoch);
      const uploaded = await resumableUpload({
        zipPath: bundle.zipPath,
        fileName: `sharedcraft-recovery-v${state.baseVersion + 1}-${Date.now()}.zip`,
        folderId: upToken.folderId,
        accessToken: upToken.accessToken,
        expectedSha256: bundle.sha256,
        uploadBaseUrl: options.driveUploadBaseUrl,
        onProgress: options.onProgress,
        fetchImpl: options.fetchImpl,
      });

      const committed = await options.coordinator.commit({
        epoch: options.epoch,
        parent: state.baseVersion,
        fileId: uploaded.fileId,
        sha256: uploaded.sha256,
        size: uploaded.size,
      });

      await options.stateStore.patch({
        baseVersion: committed.version,
        unsyncedChanges: false,
      });

      return {
        action: "uploaded",
        committedVersion: committed.version,
        fileId: uploaded.fileId,
      };
    } finally {
      await fsp.rm(zipPath, { force: true }).catch(() => {});
    }
  }

  // Case 2: Old host returning late (parent < remoteLatestVersion) -> back up unsynced changes safely!
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupPath = path.join(
    options.backupsDir,
    `unsynced-conflict-v${state.baseVersion}-${stamp}-${crypto.randomBytes(4).toString("hex")}`
  );
  await fsp.mkdir(backupPath, { recursive: true });

  for (const folder of folders) {
    const src = path.join(options.serverDir, folder);
    if (fs.existsSync(src)) {
      await fsp.cp(src, path.join(backupPath, folder), { recursive: true, preserveTimestamps: true });
    }
  }

  await options.stateStore.patch({
    unsyncedChanges: false,
  });

  return {
    action: "backed_up_conflict",
    backupPath,
    localBaseVersion: state.baseVersion,
    remoteLatestVersion: options.remoteLatestVersion,
  };
}
