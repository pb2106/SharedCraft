import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import archiver from "archiver";
import yauzl from "yauzl";

export interface ZipWorldResult {
  zipPath: string;
  sha256: string;
  size: number;
  fileCount: number;
}

export async function computeFileSha256(filePath: string): Promise<{ sha256: string; size: number }> {
  const hash = crypto.createHash("sha256");
  let size = 0;
  await new Promise<void>((resolve, reject) => {
    const stream = fs.createReadStream(filePath);
    stream.on("data", (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      size += buf.length;
      hash.update(buf);
    });
    stream.on("error", reject);
    stream.on("end", resolve);
  });
  return { sha256: hash.digest("hex"), size };
}

/**
 * Recursively walks a directory and streams all files into a zip archive,
 * excluding any `session.lock` file at any nesting depth.
 * Entry paths are normalized to POSIX `/` separators for cross-OS portability.
 */
export async function zipWorldDirectory(
  worldDir: string,
  outputZipPath: string,
  options?: { compressionLevel?: number }
): Promise<ZipWorldResult> {
  const resolvedWorld = path.resolve(worldDir);
  const stat = await fsp.stat(resolvedWorld);
  if (!stat.isDirectory()) {
    throw new Error(`World path is not a directory: ${resolvedWorld}`);
  }

  await fsp.mkdir(path.dirname(path.resolve(outputZipPath)), { recursive: true });

  const archive = archiver("zip", {
    zlib: { level: options?.compressionLevel ?? 6 },
  });

  const hash = crypto.createHash("sha256");
  let byteSize = 0;
  let fileCount = 0;

  const outputStream = fs.createWriteStream(outputZipPath);

  const donePromise = new Promise<void>((resolve, reject) => {
    outputStream.on("close", resolve);
    outputStream.on("error", reject);
    archive.on("error", reject);
    archive.on("warning", (err) => {
      if (err.code !== "ENOENT") reject(err);
    });
  });

  archive.on("data", (chunk: Buffer) => {
    byteSize += chunk.length;
    hash.update(chunk);
  });

  archive.pipe(outputStream);

  async function walk(currentDir: string, relativeBase: string): Promise<void> {
    const entries = await fsp.readdir(currentDir, { withFileTypes: true });
    // Sort for deterministic zip ordering
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (entry.name === "session.lock") {
        continue; // Never pack Minecraft's session.lock
      }
      const fullPath = path.join(currentDir, entry.name);
      const posixRel = relativeBase ? `${relativeBase}/${entry.name}` : entry.name;

      if (entry.isDirectory()) {
        await walk(fullPath, posixRel);
      } else if (entry.isFile()) {
        archive.file(fullPath, { name: posixRel });
        fileCount++;
      }
      // Symlinks are intentionally skipped to keep world archives portable and safe.
    }
  }

  await walk(resolvedWorld, "");
  await archive.finalize();
  await donePromise;

  return {
    zipPath: path.resolve(outputZipPath),
    sha256: hash.digest("hex"),
    size: byteSize,
    fileCount,
  };
}

/**
 * Validates that a zip entry path cannot escape `destDir` via path traversal,
 * absolute paths, Windows drive prefixes, or null bytes.
 */
export function resolveSafeZipEntryPath(entryName: string, destDir: string): string {
  if (!entryName || entryName.includes("\0")) {
    throw new Error(`Blocked unsafe zip entry name: ${JSON.stringify(entryName)}`);
  }

  // Normalize Windows backslashes to POSIX slashes before checking segments
  const normalized = entryName.replace(/\\/g, "/");

  // Reject absolute POSIX paths or Windows drive paths (e.g. C:/foo, //server/share)
  if (normalized.startsWith("/") || /^[a-zA-Z]:/.test(normalized)) {
    throw new Error(`Blocked absolute zip entry path: ${entryName}`);
  }

  const segments = normalized.split("/");
  for (const seg of segments) {
    if (seg === "..") {
      throw new Error(`Blocked zip path traversal entry: ${entryName}`);
    }
  }

  const resolvedDest = path.resolve(destDir);
  const targetPath = path.resolve(resolvedDest, ...segments.filter((s) => s.length > 0 && s !== "."));

  if (targetPath !== resolvedDest && !targetPath.startsWith(resolvedDest + path.sep)) {
    throw new Error(`Blocked zip entry escaping destination directory: ${entryName}`);
  }

  return targetPath;
}

function isSymlinkEntry(entry: yauzl.Entry): boolean {
  // Upper 16 bits of externalFileAttributes hold Unix mode when created on Unix (versionMadeBy >> 8 === 3)
  const unixMode = (entry.externalFileAttributes >>> 16) & 0o170000;
  return unixMode === 0o120000;
}

/**
 * Streams a zip archive into `destDir`, blocking path traversal and symlinks.
 */
export async function extractWorldZip(zipPath: string, destDir: string): Promise<{ extractedFiles: number }> {
  const resolvedDest = path.resolve(destDir);
  await fsp.mkdir(resolvedDest, { recursive: true });

  const zipfile = await new Promise<yauzl.ZipFile>((resolve, reject) => {
    yauzl.open(zipPath, { lazyEntries: true, autoClose: true }, (err, zf) => {
      if (err || !zf) reject(err ?? new Error("Failed to open zip file"));
      else resolve(zf);
    });
  });

  let extractedFiles = 0;

  return await new Promise<{ extractedFiles: number }>((resolve, reject) => {
    let settled = false;
    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      try {
        zipfile.close();
      } catch {
        // ignore
      }
      reject(err);
    };

    zipfile.on("error", fail);
    zipfile.on("end", () => {
      if (!settled) {
        settled = true;
        resolve({ extractedFiles });
      }
    });

    zipfile.on("entry", (entry: yauzl.Entry) => {
      (async () => {
        if (isSymlinkEntry(entry)) {
          throw new Error(`Blocked symlink entry in zip: ${entry.fileName}`);
        }

        const targetPath = resolveSafeZipEntryPath(entry.fileName, resolvedDest);
        const isDir = entry.fileName.endsWith("/") || entry.fileName.endsWith("\\");

        if (isDir) {
          await fsp.mkdir(targetPath, { recursive: true });
          zipfile.readEntry();
          return;
        }

        await fsp.mkdir(path.dirname(targetPath), { recursive: true });

        const readStream = await new Promise<NodeJS.ReadableStream>((res, rej) => {
          zipfile.openReadStream(entry, (err, stream) => {
            if (err || !stream) rej(err ?? new Error(`Failed to read zip entry ${entry.fileName}`));
            else res(stream);
          });
        });

        await pipeline(readStream, fs.createWriteStream(targetPath));
        extractedFiles++;
        zipfile.readEntry();
      })().catch(fail);
    });

    zipfile.readEntry();
  });
}
