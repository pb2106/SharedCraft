import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import type { StorageTransferRequest, StorageTransferResponse } from "@sharedcraft/shared";
import {
  resumableDownload,
  resumableUpload,
  type TransferProgress,
} from "./drive-client.js";
import { computeFileSha256 } from "./zip.js";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface PresignedUploadOptions {
  zipPath: string;
  presignedUrl: string;
  fileId: string;
  requiredHeaders?: Record<string, string>;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  fetchImpl?: typeof fetch;
  onProgress?: (progress: TransferProgress) => void;
}

export interface PresignedUploadResult {
  fileId: string;
  size: number;
  sha256: string;
}

/**
 * Uploads a zip archive directly to Cloudflare R2 / S3-compatible object storage
 * via a short-lived presigned PUT URL, with exponential-backoff retry.
 */
export async function presignedUpload(
  options: PresignedUploadOptions
): Promise<PresignedUploadResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const maxRetries = options.maxRetries ?? 5;
  const retryBaseDelayMs = options.retryBaseDelayMs ?? 300;

  const { sha256, size } = await computeFileSha256(options.zipPath);

  let attempt = 0;
  let lastError: Error | null = null;

  while (attempt <= maxRetries) {
    try {
      const bodyBuffer = await fsp.readFile(options.zipPath);
      const res = await fetchImpl(options.presignedUrl, {
        method: "PUT",
        headers: {
          "content-type": "application/zip",
          "content-length": String(size),
          ...(options.requiredHeaders ?? {}),
        },
        body: bodyBuffer,
      });

      if (res.ok) {
        options.onProgress?.({ transferredBytes: size, totalBytes: size, percent: 100 });
        return {
          fileId: options.fileId,
          size,
          sha256,
        };
      }

      if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) {
        const text = await res.text().catch(() => "");
        throw new Error(`Presigned PUT rejected (${res.status}): ${text}`);
      }

      lastError = new Error(`Transient storage PUT error (${res.status})`);
    } catch (err) {
      if (err instanceof Error && err.message.startsWith("Presigned PUT rejected")) {
        throw err;
      }
      lastError = err instanceof Error ? err : new Error(String(err));
    }

    attempt++;
    if (attempt > maxRetries) break;
    await sleep(retryBaseDelayMs * Math.pow(2, attempt - 1));
  }

  throw lastError ?? new Error("Presigned upload failed after retries");
}

export interface PresignedDownloadOptions {
  presignedUrl: string;
  destPath: string;
  expectedSha256: string;
  expectedSize?: number;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  fetchImpl?: typeof fetch;
  onProgress?: (progress: TransferProgress) => void;
}

export interface PresignedDownloadResult {
  destPath: string;
  size: number;
  sha256: string;
}

/**
 * Resumable download from a presigned S3 / Cloudflare R2 GET URL using HTTP Range requests,
 * writing to a `.part` temp file, verifying SHA-256, and atomically renaming into `destPath`.
 */
export async function presignedDownload(
  options: PresignedDownloadOptions
): Promise<PresignedDownloadResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const maxRetries = options.maxRetries ?? 5;
  const retryBaseDelayMs = options.retryBaseDelayMs ?? 300;
  const destPath = path.resolve(options.destPath);
  const partPath = `${destPath}.part`;

  await fsp.mkdir(path.dirname(destPath), { recursive: true });

  let downloadedBytes = 0;
  if (fs.existsSync(partPath)) {
    downloadedBytes = (await fsp.stat(partPath)).size;
  }

  let totalBytes = options.expectedSize ?? 0;
  let attempt = 0;

  while (attempt <= maxRetries) {
    try {
      const headers: Record<string, string> = {};
      if (downloadedBytes > 0) {
        headers["range"] = `bytes=${downloadedBytes}-`;
      }

      const res = await fetchImpl(options.presignedUrl, {
        method: "GET",
        headers,
      });

      if (res.status === 416) {
        // Range not satisfiable -> check if already complete
        break;
      }

      if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) {
        const text = await res.text().catch(() => "");
        throw new Error(`Presigned GET rejected (${res.status}): ${text}`);
      }

      if (!res.ok && res.status !== 206) {
        throw new Error(`Transient storage GET error (${res.status})`);
      }

      // If server returned 200 instead of 206, restart from byte 0
      const append = res.status === 206 && downloadedBytes > 0;
      if (!append) {
        downloadedBytes = 0;
      }

      const contentLength = Number(res.headers.get("content-length") ?? "0");
      if (contentLength > 0 && totalBytes === 0) {
        totalBytes = append ? downloadedBytes + contentLength : contentLength;
      }

      if (!res.body) {
        throw new Error("Empty response body from storage download");
      }

      const nodeStream = Readable.fromWeb(res.body as unknown as import("node:stream/web").ReadableStream);
      const writeStream = fs.createWriteStream(partPath, { flags: append ? "a" : "w" });

      await new Promise<void>((resolve, reject) => {
        nodeStream.on("data", (chunk: Buffer) => {
          downloadedBytes += chunk.length;
          const total = totalBytes || downloadedBytes;
          options.onProgress?.({
            transferredBytes: downloadedBytes,
            totalBytes: total,
            percent: total > 0 ? Math.min(100, Math.round((downloadedBytes / total) * 100)) : 100,
          });
        });
        nodeStream.on("error", reject);
        writeStream.on("error", reject);
        writeStream.on("finish", resolve);
        nodeStream.pipe(writeStream);
      });

      // Verify full download size if known
      if (options.expectedSize && downloadedBytes < options.expectedSize) {
        throw new Error(
          `Incomplete download (${downloadedBytes}/${options.expectedSize} bytes); resuming...`
        );
      }
      break;
    } catch (err) {
      if (err instanceof Error && err.message.startsWith("Presigned GET rejected")) {
        throw err;
      }
      attempt++;
      if (attempt > maxRetries) {
        throw err;
      }
      await sleep(retryBaseDelayMs * Math.pow(2, attempt - 1));
    }
  }

  const check = await computeFileSha256(partPath);
  if (check.sha256 !== options.expectedSha256.toLowerCase()) {
    await fsp.rm(partPath, { force: true }).catch(() => {});
    throw new Error(
      `Downloaded world SHA-256 mismatch (expected ${options.expectedSha256.toLowerCase()}, got ${check.sha256})`
    );
  }

  await fsp.rename(partPath, destPath);
  return {
    destPath,
    size: check.size,
    sha256: check.sha256,
  };
}

export interface TransferCapableCoordinator {
  requestStorageTransfer?: (req: StorageTransferRequest) => Promise<StorageTransferResponse>;
  getDriveToken: (
    purpose: "upload" | "download",
    epoch?: number
  ) => Promise<{ accessToken: string; folderId: string }>;
}

/**
 * Unified upload helper supporting Google Drive, Cloudflare R2, and S3-compatible buckets.
 */
export async function uploadWorldArchive(options: {
  coordinator: TransferCapableCoordinator;
  epoch: number;
  zipPath: string;
  fileName: string;
  sha256?: string;
  driveUploadBaseUrl?: string;
  fetchImpl?: typeof fetch;
  onProgress?: (progress: TransferProgress) => void;
}): Promise<{ fileId: string; sha256: string; size: number }> {
  if (options.coordinator.requestStorageTransfer) {
    const transfer = await options.coordinator.requestStorageTransfer({
      purpose: "upload",
      epoch: options.epoch,
      fileName: options.fileName,
      sha256: options.sha256,
    });

    if (transfer.provider === "gdrive") {
      const uploaded = await resumableUpload({
        zipPath: options.zipPath,
        fileName: options.fileName,
        folderId: transfer.folderId,
        accessToken: transfer.accessToken,
        uploadBaseUrl: options.driveUploadBaseUrl,
        fetchImpl: options.fetchImpl,
        onProgress: options.onProgress,
      });
      return {
        fileId: uploaded.fileId,
        sha256: uploaded.sha256,
        size: uploaded.size,
      };
    }

    return presignedUpload({
      zipPath: options.zipPath,
      presignedUrl: transfer.presignedUrl,
      fileId: transfer.fileId,
      requiredHeaders: transfer.requiredHeaders,
      fetchImpl: options.fetchImpl,
      onProgress: options.onProgress,
    });
  }

  // Legacy fallback for direct Drive-only coordinators/mocks
  const token = await options.coordinator.getDriveToken("upload", options.epoch);
  const uploaded = await resumableUpload({
    zipPath: options.zipPath,
    fileName: options.fileName,
    folderId: token.folderId,
    accessToken: token.accessToken,
    uploadBaseUrl: options.driveUploadBaseUrl,
    fetchImpl: options.fetchImpl,
    onProgress: options.onProgress,
  });
  return {
    fileId: uploaded.fileId,
    sha256: uploaded.sha256,
    size: uploaded.size,
  };
}

/**
 * Unified download helper supporting Google Drive, Cloudflare R2, and S3-compatible buckets.
 */
export async function downloadWorldArchive(options: {
  coordinator: TransferCapableCoordinator;
  fileId: string;
  destPath: string;
  expectedSha256: string;
  expectedSize?: number;
  driveApiBaseUrl?: string;
  fetchImpl?: typeof fetch;
  onProgress?: (progress: TransferProgress) => void;
}): Promise<{ destPath: string; sha256: string; size: number }> {
  if (options.coordinator.requestStorageTransfer) {
    const transfer = await options.coordinator.requestStorageTransfer({
      purpose: "download",
      fileId: options.fileId,
    });

    if (transfer.provider === "gdrive") {
      const downloaded = await resumableDownload({
        fileId: options.fileId,
        accessToken: transfer.accessToken,
        destPath: options.destPath,
        expectedSha256: options.expectedSha256,
        expectedSize: options.expectedSize,
        apiBaseUrl: options.driveApiBaseUrl,
        fetchImpl: options.fetchImpl,
        onProgress: options.onProgress,
      });
      return {
        destPath: downloaded.filePath,
        sha256: downloaded.sha256,
        size: downloaded.size,
      };
    }

    return presignedDownload({
      presignedUrl: transfer.presignedUrl,
      destPath: options.destPath,
      expectedSha256: options.expectedSha256,
      expectedSize: options.expectedSize,
      fetchImpl: options.fetchImpl,
      onProgress: options.onProgress,
    });
  }

  // Legacy fallback for direct Drive-only coordinators/mocks
  const token = await options.coordinator.getDriveToken("download");
  const downloaded = await resumableDownload({
    fileId: options.fileId,
    accessToken: token.accessToken,
    destPath: options.destPath,
    expectedSha256: options.expectedSha256,
    expectedSize: options.expectedSize,
    apiBaseUrl: options.driveApiBaseUrl,
    fetchImpl: options.fetchImpl,
    onProgress: options.onProgress,
  });
  return {
    destPath: downloaded.filePath,
    sha256: downloaded.sha256,
    size: downloaded.size,
  };
}
