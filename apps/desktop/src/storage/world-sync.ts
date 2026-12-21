import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import {
  resumableDownload,
  resumableUpload,
  type TransferProgress,
} from "./drive-client.js";
import { computeFileSha256, extractWorldZip, zipWorldDirectory } from "./zip.js";

export interface SafeInstallOptions {
  zipPath: string;
  expectedSha256: string;
  targetWorldDir: string;
  backupsDir: string;
  tempRootDir?: string;
}

export interface SafeInstallResult {
  worldDir: string;
  backupPath: string | null;
  extractedFiles: number;
}

/**
 * Safely installs a world archive into `targetWorldDir`:
 * 1. Verifies the zip SHA-256 checksum.
 * 2. Extracts into an isolated temp folder (blocking zip path traversal & symlinks).
 * 3. Always backs up any existing world into `backupsDir` before modifying `targetWorldDir`.
 * 4. Swaps the extracted temp folder into `targetWorldDir` with automatic rollback on failure.
 */
export async function safeInstallWorldFromZip(options: SafeInstallOptions): Promise<SafeInstallResult> {
  const targetDir = path.resolve(options.targetWorldDir);
  const backupsDir = path.resolve(options.backupsDir);
  const tempRoot = path.resolve(options.tempRootDir ?? path.dirname(targetDir));

  // 1. Verify zip checksum before touching anything
  const check = await computeFileSha256(options.zipPath);
  if (check.sha256 !== options.expectedSha256.toLowerCase()) {
    throw new Error(
      `Refusing to install world: zip SHA-256 mismatch (expected ${options.expectedSha256.toLowerCase()}, got ${check.sha256})`
    );
  }

  await fsp.mkdir(tempRoot, { recursive: true });
  await fsp.mkdir(path.dirname(targetDir), { recursive: true });

  const stageDir = path.join(
    tempRoot,
    `.sharedcraft-stage-${Date.now()}-${crypto.randomBytes(6).toString("hex")}`
  );

  let backupPath: string | null = null;
  let movedOldWorld = false;

  try {
    // 2. Extract into isolated temp staging directory
    const { extractedFiles } = await extractWorldZip(options.zipPath, stageDir);

    // 3. Back up existing world before replacing it (NEVER overwrite/delete without backup first)
    if (fs.existsSync(targetDir)) {
      await fsp.mkdir(backupsDir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      backupPath = path.join(
        backupsDir,
        `world-backup-${stamp}-${crypto.randomBytes(4).toString("hex")}`
      );
      await moveDirectory(targetDir, backupPath);
      movedOldWorld = true;
    }

    // 4. Swap staged world into targetWorldDir
    await moveDirectory(stageDir, targetDir);

    return {
      worldDir: targetDir,
      backupPath,
      extractedFiles,
    };
  } catch (err) {
    // Rollback: restore the backed-up world if we already moved it out of targetDir
    if (movedOldWorld && backupPath && fs.existsSync(backupPath) && !fs.existsSync(targetDir)) {
      await moveDirectory(backupPath, targetDir).catch(() => {
        // Backup remains intact at backupPath even if rollback rename fails
      });
    }
    throw err;
  } finally {
    // Always clean up staging dir if it still exists
    if (fs.existsSync(stageDir)) {
      await fsp.rm(stageDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

async function moveDirectory(src: string, dest: string): Promise<void> {
  try {
    await fsp.rename(src, dest);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "EXDEV") {
      // Cross-device fallback: copy first, then remove source
      await fsp.cp(src, dest, { recursive: true, preserveTimestamps: true });
      await fsp.rm(src, { recursive: true, force: true });
    } else {
      throw err;
    }
  }
}

export interface SyncUploadWorldOptions {
  worldDir: string;
  tempDir: string;
  fileName: string;
  folderId: string;
  accessToken: string;
  chunkSize?: number;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  uploadBaseUrl?: string;
  onProgress?: (progress: TransferProgress) => void;
  fetchImpl?: typeof fetch;
}

/**
 * Zips a world directory (streaming, excluding session.lock), uploads it to Drive with resume/retry,
 * and cleans up the temporary zip file.
 */
export async function syncUploadWorld(options: SyncUploadWorldOptions) {
  await fsp.mkdir(options.tempDir, { recursive: true });
  const zipPath = path.join(
    options.tempDir,
    `upload-${Date.now()}-${crypto.randomBytes(4).toString("hex")}.zip`
  );

  try {
    const zipped = await zipWorldDirectory(options.worldDir, zipPath);
    const uploaded = await resumableUpload({
      zipPath: zipped.zipPath,
      fileName: options.fileName,
      folderId: options.folderId,
      accessToken: options.accessToken,
      expectedSha256: zipped.sha256,
      chunkSize: options.chunkSize,
      maxRetries: options.maxRetries,
      retryBaseDelayMs: options.retryBaseDelayMs,
      uploadBaseUrl: options.uploadBaseUrl,
      onProgress: options.onProgress,
      fetchImpl: options.fetchImpl,
    });
    return {
      fileId: uploaded.fileId,
      sha256: uploaded.sha256,
      size: uploaded.size,
      fileCount: zipped.fileCount,
    };
  } finally {
    await fsp.rm(zipPath, { force: true }).catch(() => {});
  }
}

export interface SyncDownloadWorldOptions {
  fileId: string;
  expectedSha256: string;
  expectedSize?: number;
  accessToken: string;
  targetWorldDir: string;
  backupsDir: string;
  tempDir: string;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  apiBaseUrl?: string;
  onProgress?: (progress: TransferProgress) => void;
  fetchImpl?: typeof fetch;
}

/**
 * Downloads a world archive to a temp folder with resume/retry, verifies SHA-256,
 * backs up the existing local world, and swaps the new world into place.
 */
export async function syncDownloadWorld(options: SyncDownloadWorldOptions): Promise<SafeInstallResult> {
  await fsp.mkdir(options.tempDir, { recursive: true });
  const tempZip = path.join(
    options.tempDir,
    `download-${Date.now()}-${crypto.randomBytes(4).toString("hex")}.zip.part`
  );

  try {
    await resumableDownload({
      fileId: options.fileId,
      destPath: tempZip,
      accessToken: options.accessToken,
      expectedSha256: options.expectedSha256,
      expectedSize: options.expectedSize,
      maxRetries: options.maxRetries,
      retryBaseDelayMs: options.retryBaseDelayMs,
      apiBaseUrl: options.apiBaseUrl,
      onProgress: options.onProgress,
      fetchImpl: options.fetchImpl,
    });

    return await safeInstallWorldFromZip({
      zipPath: tempZip,
      expectedSha256: options.expectedSha256,
      targetWorldDir: options.targetWorldDir,
      backupsDir: options.backupsDir,
      tempRootDir: options.tempDir,
    });
  } finally {
    await fsp.rm(tempZip, { force: true }).catch(() => {});
  }
}
