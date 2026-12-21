import crypto from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import { resumableUpload, type TransferProgress } from "../storage/drive-client.js";
import { discoverWorldFolders, zipWorldBundle } from "../storage/world-bundle.js";
import type { MinecraftServerRunner } from "./runner.js";
import type { CoordinatorClient } from "./session.js";

export interface CheckpointOptions {
  runner: MinecraftServerRunner;
  coordinator: CoordinatorClient;
  epoch: number;
  baseVersion: number;
  serverDir: string;
  tempDir: string;
  levelName?: string;
  saveConfirmTimeoutMs?: number;
  driveUploadBaseUrl?: string;
  fetchImpl?: typeof fetch;
  onProgress?: (progress: TransferProgress) => void;
  /**
   * Optional hook for testing copy failures to verify `save-on` is ALWAYS sent.
   */
  copyDirImpl?: (src: string, dest: string) => Promise<void>;
}

export interface CheckpointResult {
  committedVersion: number;
  fileId: string;
  sha256: string;
  size: number;
}

async function copyWorldFolderExcludingLock(srcDir: string, destDir: string): Promise<void> {
  await fsp.mkdir(destDir, { recursive: true });
  const entries = await fsp.readdir(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === "session.lock") continue;
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      await copyWorldFolderExcludingLock(srcPath, destPath);
    } else if (entry.isFile()) {
      await fsp.copyFile(srcPath, destPath);
    }
  }
}

function waitForSaveConfirmation(runner: MinecraftServerRunner, timeoutMs: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const onSaved = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      runner.off("saved", onSaved);
      reject(new Error(`Timed out waiting for Minecraft "Saved the game" confirmation (${timeoutMs}ms)`));
    }, timeoutMs);

    runner.once("saved", onSaved);
  });
}

/**
 * Performs a safe live checkpoint while Minecraft is running:
 *   1. `save-off`
 *   2. `save-all flush` + wait for confirmation
 *   3. Copy all world folders to a temporary snapshot directory
 *   4. ALWAYS send `save-on` in `finally`, even if flush or copy fails!
 *   5. Outside the `save-off` window: zip the copy, upload to Drive, and commit the new version.
 */
export async function runLiveCheckpoint(options: CheckpointOptions): Promise<CheckpointResult> {
  const levelName = options.levelName ?? "world";
  const saveConfirmTimeoutMs = options.saveConfirmTimeoutMs ?? 30_000;
  const copyImpl = options.copyDirImpl ?? copyWorldFolderExcludingLock;

  await fsp.mkdir(options.tempDir, { recursive: true });
  const snapshotRoot = path.join(
    options.tempDir,
    `checkpoint-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`
  );
  const zipPath = `${snapshotRoot}.zip`;

  try {
    // Critical section: world saving is paused ONLY during flush + local file copy
    options.runner.sendCommand("save-off");
    try {
      const savedPromise = waitForSaveConfirmation(options.runner, saveConfirmTimeoutMs);
      options.runner.sendCommand("save-all flush");
      await savedPromise;

      const folders = discoverWorldFolders(options.serverDir, levelName);
      if (folders.length === 0) {
        throw new Error(`No world folders found for level "${levelName}" during checkpoint`);
      }

      await fsp.mkdir(snapshotRoot, { recursive: true });
      for (const folder of folders) {
        await copyImpl(path.join(options.serverDir, folder), path.join(snapshotRoot, folder));
      }
    } finally {
      // INVARIANT: Always re-enable saving, even if save-all or copy fails!
      try {
        options.runner.sendCommand("save-on");
      } catch {
        // Only possible if process already died
      }
    }

    // Outside critical section: zip snapshot copy, upload to Drive, commit
    const bundle = await zipWorldBundle(snapshotRoot, zipPath, levelName);
    const upToken = await options.coordinator.getDriveToken("upload", options.epoch);
    const uploaded = await resumableUpload({
      zipPath: bundle.zipPath,
      fileName: `sharedcraft-checkpoint-v${options.baseVersion + 1}-${Date.now()}.zip`,
      folderId: upToken.folderId,
      accessToken: upToken.accessToken,
      expectedSha256: bundle.sha256,
      uploadBaseUrl: options.driveUploadBaseUrl,
      onProgress: options.onProgress,
      fetchImpl: options.fetchImpl,
    });

    const committed = await options.coordinator.commit({
      epoch: options.epoch,
      parent: options.baseVersion,
      fileId: uploaded.fileId,
      sha256: uploaded.sha256,
      size: uploaded.size,
    });

    return {
      committedVersion: committed.version,
      fileId: uploaded.fileId,
      sha256: uploaded.sha256,
      size: uploaded.size,
    };
  } finally {
    await fsp.rm(snapshotRoot, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(zipPath, { force: true }).catch(() => {});
  }
}
