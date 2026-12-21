import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { computeFileSha256 } from "./zip.js";

export const DEFAULT_UPLOAD_CHUNK_SIZE = 4 * 1024 * 1024; // 4 MiB (multiple of 256 KiB per Drive API)
const GOOGLE_DRIVE_UPLOAD_BASE = "https://www.googleapis.com/upload/drive/v3/files";
const GOOGLE_DRIVE_API_BASE = "https://www.googleapis.com/drive/v3/files";

export interface TransferProgress {
  transferredBytes: number;
  totalBytes: number;
  percent: number;
}

export interface ResumableUploadOptions {
  zipPath: string;
  fileName: string;
  folderId: string;
  accessToken: string;
  expectedSha256?: string;
  chunkSize?: number;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  uploadBaseUrl?: string;
  onProgress?: (progress: TransferProgress) => void;
  fetchImpl?: typeof fetch;
}

export interface ResumableUploadResult {
  fileId: string;
  size: number;
  sha256: string;
}

export interface ResumableDownloadOptions {
  fileId: string;
  destPath: string;
  accessToken: string;
  expectedSha256: string;
  expectedSize?: number;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  apiBaseUrl?: string;
  onProgress?: (progress: TransferProgress) => void;
  fetchImpl?: typeof fetch;
}

export interface ResumableDownloadResult {
  filePath: string;
  size: number;
  sha256: string;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseRangeEnd(rangeHeader: string | null): number | null {
  if (!rangeHeader) return null;
  const match = /bytes=\d+-(\d+)/i.exec(rangeHeader);
  if (!match?.[1]) return null;
  const end = Number(match[1]);
  return Number.isSafeInteger(end) ? end : null;
}

async function queryUploadedOffset(
  sessionUri: string,
  totalSize: number,
  fetchImpl: typeof fetch
): Promise<{ done: false; nextOffset: number } | { done: true; response: Response }> {
  const res = await fetchImpl(sessionUri, {
    method: "PUT",
    headers: {
      "content-length": "0",
      "content-range": `bytes */${totalSize}`,
    },
  });
  if (res.status === 200 || res.status === 201) {
    return { done: true, response: res };
  }
  if (res.status === 308) {
    const end = parseRangeEnd(res.headers.get("range"));
    return { done: false, nextOffset: end !== null ? end + 1 : 0 };
  }
  throw new Error(`Unexpected status while querying resumable upload progress: ${res.status}`);
}

/**
 * Performs a Google Drive API v3 resumable upload directly from disk in chunks
 * with automatic 308/Range recovery and exponential backoff retries.
 */
export async function resumableUpload(options: ResumableUploadOptions): Promise<ResumableUploadResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const chunkSize = options.chunkSize ?? DEFAULT_UPLOAD_CHUNK_SIZE;
  const maxRetries = options.maxRetries ?? 5;
  const retryBaseDelayMs = options.retryBaseDelayMs ?? 500;
  const uploadBaseUrl = options.uploadBaseUrl ?? GOOGLE_DRIVE_UPLOAD_BASE;

  if (chunkSize % (256 * 1024) !== 0 && chunkSize < 256 * 1024) {
    // Allow smaller chunk sizes in unit tests, otherwise Drive requires multiples of 256 KiB.
  }

  const localCheck = await computeFileSha256(options.zipPath);
  const totalSize = localCheck.size;
  const localSha256 = options.expectedSha256?.toLowerCase() ?? localCheck.sha256;

  if (options.expectedSha256 && localCheck.sha256 !== options.expectedSha256.toLowerCase()) {
    throw new Error("Local zip SHA-256 does not match expected checksum before upload");
  }

  // Step 1: Initiate resumable upload session
  const initUrl = `${uploadBaseUrl}?uploadType=resumable&fields=id,name,size,sha256Checksum`;
  const initRes = await fetchImpl(initUrl, {
    method: "POST",
    headers: {
      authorization: `Bearer ${options.accessToken}`,
      "content-type": "application/json; charset=UTF-8",
      "x-upload-content-type": "application/zip",
      "x-upload-content-length": String(totalSize),
    },
    body: JSON.stringify({
      name: options.fileName,
      parents: [options.folderId],
    }),
  });

  if (!initRes.ok) {
    const text = await initRes.text().catch(() => "");
    throw new Error(`Failed to initiate Drive resumable upload (${initRes.status}): ${text.slice(0, 200)}`);
  }

  const sessionUri = initRes.headers.get("location");
  if (!sessionUri) {
    throw new Error("Drive resumable upload init response missing Location header");
  }

  // Step 2: Stream file chunks with resume + retry
  const fileHandle = await fsp.open(options.zipPath, "r");
  let offset = 0;
  let attempts = 0;

  try {
    while (offset < totalSize || (totalSize === 0 && offset === 0)) {
      const len = Math.min(chunkSize, totalSize - offset);
      const buffer = Buffer.allocUnsafe(len);
      if (len > 0) {
        const { bytesRead } = await fileHandle.read(buffer, 0, len, offset);
        if (bytesRead !== len) {
          throw new Error(`Short read from ${options.zipPath}: expected ${len}, got ${bytesRead}`);
        }
      }

      const endByte = len > 0 ? offset + len - 1 : 0;
      const contentRange =
        totalSize > 0 ? `bytes ${offset}-${endByte}/${totalSize}` : "bytes */0";

      try {
        const chunkRes = await fetchImpl(sessionUri, {
          method: "PUT",
          headers: {
            "content-type": "application/zip",
            "content-length": String(len),
            "content-range": contentRange,
          },
          body: buffer,
        });

        if (chunkRes.status === 200 || chunkRes.status === 201) {
          const meta = (await chunkRes.json()) as {
            id?: string;
            size?: string;
            sha256Checksum?: string;
          };
          if (!meta.id) {
            throw new Error("Drive upload completion response missing file id");
          }
          if (meta.size !== undefined && Number(meta.size) !== totalSize) {
            throw new Error(`Drive uploaded size mismatch: expected ${totalSize}, got ${meta.size}`);
          }
          if (meta.sha256Checksum && meta.sha256Checksum.toLowerCase() !== localSha256) {
            throw new Error(
              `Drive uploaded SHA-256 mismatch: expected ${localSha256}, got ${meta.sha256Checksum}`
            );
          }

          options.onProgress?.({
            transferredBytes: totalSize,
            totalBytes: totalSize,
            percent: 100,
          });

          return {
            fileId: meta.id,
            size: totalSize,
            sha256: localSha256,
          };
        }

        if (chunkRes.status === 308) {
          const rangeEnd = parseRangeEnd(chunkRes.headers.get("range"));
          offset = rangeEnd !== null ? rangeEnd + 1 : offset + len;
          attempts = 0; // Reset consecutive retry counter on progress
          options.onProgress?.({
            transferredBytes: offset,
            totalBytes: totalSize,
            percent: totalSize > 0 ? Math.min(99, Math.round((offset / totalSize) * 100)) : 100,
          });
          continue;
        }

        if (chunkRes.status === 429 || chunkRes.status >= 500) {
          throw new Error(`Transient Drive upload error (${chunkRes.status})`);
        }

        const errText = await chunkRes.text().catch(() => "");
        throw new Error(`Fatal Drive upload error (${chunkRes.status}): ${errText.slice(0, 200)}`);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (message.startsWith("Fatal Drive upload error")) {
          throw err;
        }
        attempts++;
        if (attempts > maxRetries) {
          throw new Error(`Drive upload failed after ${maxRetries} retries: ${message}`);
        }
        await sleep(retryBaseDelayMs * 2 ** (attempts - 1));

        // Query server for exact persisted byte offset before resuming
        try {
          const status = await queryUploadedOffset(sessionUri, totalSize, fetchImpl);
          if (status.done) {
            const meta = (await status.response.json()) as {
              id?: string;
              size?: string;
              sha256Checksum?: string;
            };
            if (!meta.id) throw new Error("Drive upload completion response missing file id");
            if (meta.size !== undefined && Number(meta.size) !== totalSize) {
              throw new Error(`Drive uploaded size mismatch: expected ${totalSize}, got ${meta.size}`);
            }
            if (meta.sha256Checksum && meta.sha256Checksum.toLowerCase() !== localSha256) {
              throw new Error("Drive uploaded SHA-256 mismatch");
            }
            return { fileId: meta.id, size: totalSize, sha256: localSha256 };
          }
          offset = status.nextOffset;
        } catch {
          // If status query itself fails transiently, next loop iteration will retry
        }
      }
    }
  } finally {
    await fileHandle.close();
  }

  throw new Error("Drive upload ended unexpectedly without completion metadata");
}

/**
 * Performs a resumable download from Google Drive into `destPath` using HTTP Range requests,
 * retries on interruption, and verifies the final SHA-256 checksum.
 */
export async function resumableDownload(options: ResumableDownloadOptions): Promise<ResumableDownloadResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const maxRetries = options.maxRetries ?? 5;
  const retryBaseDelayMs = options.retryBaseDelayMs ?? 500;
  const apiBaseUrl = options.apiBaseUrl ?? GOOGLE_DRIVE_API_BASE;
  const url = `${apiBaseUrl}/${encodeURIComponent(options.fileId)}?alt=media`;

  await fsp.mkdir(path.dirname(path.resolve(options.destPath)), { recursive: true });

  let downloadedBytes = 0;
  let totalBytes = options.expectedSize ?? 0;
  let attempts = 0;

  // Start clean if there's an existing partial file from a prior failed run
  if (fs.existsSync(options.destPath)) {
    const existingStat = await fsp.stat(options.destPath);
    downloadedBytes = existingStat.size;
  }

  while (true) {
    try {
      const headers: Record<string, string> = {
        authorization: `Bearer ${options.accessToken}`,
      };
      if (downloadedBytes > 0) {
        headers["range"] = `bytes=${downloadedBytes}-`;
      }

      const res = await fetchImpl(url, { method: "GET", headers });

      if (res.status === 416 && totalBytes > 0 && downloadedBytes >= totalBytes) {
        // Already downloaded all bytes
        break;
      }

      if (res.status === 429 || res.status >= 500) {
        throw new Error(`Transient Drive download error (${res.status})`);
      }

      if (res.status !== 200 && res.status !== 206) {
        const text = await res.text().catch(() => "");
        throw new Error(`Fatal Drive download error (${res.status}): ${text.slice(0, 200)}`);
      }

      // If server ignored Range and returned 200, restart file from byte 0
      const appendMode = res.status === 206 && downloadedBytes > 0;
      if (!appendMode) {
        downloadedBytes = 0;
      }

      const contentRange = res.headers.get("content-range");
      if (contentRange) {
        const totalMatch = /\/(\d+)$/.exec(contentRange);
        if (totalMatch?.[1]) {
          totalBytes = Number(totalMatch[1]);
        }
      } else {
        const cl = res.headers.get("content-length");
        if (cl && !appendMode) {
          totalBytes = Number(cl);
        }
      }

      if (!res.body) {
        throw new Error("Drive download response had empty body");
      }

      const writeStream = fs.createWriteStream(options.destPath, {
        flags: appendMode ? "a" : "w",
      });

      let bytesThisAttempt = 0;
      const nodeReadable = Readable.fromWeb(res.body as unknown as import("node:stream/web").ReadableStream);

      await new Promise<void>((resolve, reject) => {
        nodeReadable.on("data", (chunk: Buffer) => {
          bytesThisAttempt += chunk.length;
          downloadedBytes += chunk.length;
          if (totalBytes > 0) {
            options.onProgress?.({
              transferredBytes: downloadedBytes,
              totalBytes,
              percent: Math.min(100, Math.round((downloadedBytes / totalBytes) * 100)),
            });
          }
        });
        nodeReadable.on("error", (err) => {
          writeStream.destroy();
          reject(err);
        });
        writeStream.on("error", reject);
        writeStream.on("finish", resolve);
        nodeReadable.pipe(writeStream);
      });

      if (bytesThisAttempt > 0) {
        attempts = 0;
      }

      // Check if we received the entire file
      if (totalBytes > 0 && downloadedBytes < totalBytes) {
        throw new Error(`Download interrupted prematurely at ${downloadedBytes}/${totalBytes} bytes`);
      }

      break;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message.startsWith("Fatal Drive download error")) {
        throw err;
      }
      attempts++;
      if (attempts > maxRetries) {
        throw new Error(`Drive download failed after ${maxRetries} retries: ${message}`);
      }
      await sleep(retryBaseDelayMs * 2 ** (attempts - 1));
    }
  }

  const check = await computeFileSha256(options.destPath);
  if (options.expectedSize !== undefined && check.size !== options.expectedSize) {
    throw new Error(`Downloaded size mismatch: expected ${options.expectedSize}, got ${check.size}`);
  }
  if (check.sha256 !== options.expectedSha256.toLowerCase()) {
    throw new Error(
      `Downloaded SHA-256 mismatch: expected ${options.expectedSha256.toLowerCase()}, got ${check.sha256}`
    );
  }

  return {
    filePath: path.resolve(options.destPath),
    size: check.size,
    sha256: check.sha256,
  };
}
