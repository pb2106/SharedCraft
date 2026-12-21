import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import archiver from "archiver";
import { computeFileSha256, extractWorldZip, type ZipWorldResult } from "./zip.js";

/**
 * Discovers all world folders inside `serverDir` for a given `levelName`:
 * always includes `<levelName>` (containing overworld, DIM-1, DIM1, playerdata, advancements, stats, data)
 * plus `<levelName>_nether` and `<levelName>_the_end` if present (Paper/Spigot layout).
 */
export function discoverWorldFolders(serverDir: string, levelName = "world"): string[] {
  const candidates = [levelName, `${levelName}_nether`, `${levelName}_the_end`];
  return candidates.filter((name) => {
    const full = path.join(serverDir, name);
    return fs.existsSync(full) && fs.statSync(full).isDirectory();
  });
}

/**
 * Streams all discovered world folders into a single zip archive preserving each folder name
 * at the root of the archive (e.g. `world/level.dat`, `world/DIM-1/...`, `world/playerdata/...`,
 * `world_nether/...`), excluding `session.lock` at every nesting depth.
 */
export async function zipWorldBundle(
  serverDir: string,
  outputZipPath: string,
  levelName = "world"
): Promise<ZipWorldResult & { folders: string[] }> {
  const folders = discoverWorldFolders(serverDir, levelName);
  if (folders.length === 0) {
    throw new Error(`No world folders found for level "${levelName}" in ${serverDir}`);
  }

  await fsp.mkdir(path.dirname(path.resolve(outputZipPath)), { recursive: true });

  const archive = archiver("zip", { zlib: { level: 6 } });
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

  async function walk(currentDir: string, posixBase: string): Promise<void> {
    const entries = await fsp.readdir(currentDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (entry.name === "session.lock") continue;
      const fullPath = path.join(currentDir, entry.name);
      const posixRel = `${posixBase}/${entry.name}`;
      if (entry.isDirectory()) {
        await walk(fullPath, posixRel);
      } else if (entry.isFile()) {
        archive.file(fullPath, { name: posixRel });
        fileCount++;
      }
    }
  }

  for (const folder of folders) {
    await walk(path.join(serverDir, folder), folder);
  }

  await archive.finalize();
  await donePromise;

  return {
    zipPath: path.resolve(outputZipPath),
    sha256: hash.digest("hex"),
    size: byteSize,
    fileCount,
    folders,
  };
}

async function moveDirSafe(src: string, dest: string): Promise<void> {
  try {
    await fsp.rename(src, dest);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "EXDEV") {
      await fsp.cp(src, dest, { recursive: true, preserveTimestamps: true });
      await fsp.rm(src, { recursive: true, force: true });
    } else {
      throw err;
    }
  }
}

/**
 * Installs a world bundle zip into `serverDir`:
 * 1. Verifies zip SHA-256.
 * 2. Extracts to an isolated staging directory (blocking path traversal & symlinks).
 * 3. Backs up ALL existing world folders in `serverDir` to `backupsDir` before touching them.
 * 4. Swaps each extracted world folder into `serverDir` with automatic rollback on failure.
 */
export async function installWorldBundleFromZip(options: {
  zipPath: string;
  expectedSha256: string;
  serverDir: string;
  backupsDir: string;
  tempRootDir?: string;
  levelName?: string;
}): Promise<{ backupPath: string | null; installedFolders: string[] }> {
  const serverDir = path.resolve(options.serverDir);
  const backupsDir = path.resolve(options.backupsDir);
  const levelName = options.levelName ?? "world";
  const tempRoot = path.resolve(options.tempRootDir ?? serverDir);

  const check = await computeFileSha256(options.zipPath);
  if (check.sha256 !== options.expectedSha256.toLowerCase()) {
    throw new Error(
      `World bundle SHA-256 mismatch (expected ${options.expectedSha256.toLowerCase()}, got ${check.sha256})`
    );
  }

  await fsp.mkdir(serverDir, { recursive: true });
  await fsp.mkdir(tempRoot, { recursive: true });

  const stageDir = path.join(
    tempRoot,
    `.sharedcraft-bundle-${Date.now()}-${crypto.randomBytes(6).toString("hex")}`
  );

  let backupPath: string | null = null;
  const backedUpFolders: string[] = [];
  const installedFolders: string[] = [];

  try {
    await extractWorldZip(options.zipPath, stageDir);

    const stagedEntries = (await fsp.readdir(stageDir, { withFileTypes: true }))
      .filter((e) => e.isDirectory())
      .map((e) => e.name);

    // Handle legacy single-world zips where level.dat is at the root of the zip
    let foldersToInstall: Array<{ name: string; srcPath: string }>;
    if (fs.existsSync(path.join(stageDir, "level.dat"))) {
      foldersToInstall = [{ name: levelName, srcPath: stageDir }];
    } else {
      foldersToInstall = stagedEntries.map((name) => ({
        name,
        srcPath: path.join(stageDir, name),
      }));
    }

    if (foldersToInstall.length === 0) {
      throw new Error("World archive contained no world folders or level.dat");
    }

    // Back up any existing world folders before swapping
    const existingFolders = discoverWorldFolders(serverDir, levelName);
    const allExistingToBackup = Array.from(
      new Set([...existingFolders, ...foldersToInstall.map((f) => f.name)])
    ).filter((name) => fs.existsSync(path.join(serverDir, name)));

    if (allExistingToBackup.length > 0) {
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      backupPath = path.join(
        backupsDir,
        `bundle-backup-${stamp}-${crypto.randomBytes(4).toString("hex")}`
      );
      await fsp.mkdir(backupPath, { recursive: true });
      for (const name of allExistingToBackup) {
        await moveDirSafe(path.join(serverDir, name), path.join(backupPath, name));
        backedUpFolders.push(name);
      }
    }

    // Swap staged folders into serverDir
    for (const folder of foldersToInstall) {
      await moveDirSafe(folder.srcPath, path.join(serverDir, folder.name));
      installedFolders.push(folder.name);
    }

    return { backupPath, installedFolders };
  } catch (err) {
    // Rollback on failure: remove any partial installs and restore backed-up folders
    for (const name of installedFolders) {
      await fsp.rm(path.join(serverDir, name), { recursive: true, force: true }).catch(() => {});
    }
    if (backupPath) {
      for (const name of backedUpFolders) {
        const from = path.join(backupPath, name);
        const to = path.join(serverDir, name);
        if (fs.existsSync(from) && !fs.existsSync(to)) {
          await moveDirSafe(from, to).catch(() => {});
        }
      }
    }
    throw err;
  } finally {
    if (fs.existsSync(stageDir)) {
      await fsp.rm(stageDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}
