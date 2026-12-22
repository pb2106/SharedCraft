import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import type { ModEntry, ServerType } from "@sharedcraft/shared";
import { computeFileHash, downloadAndVerifyFile } from "./vanilla.js";

export interface SyncModsResult {
  targetDir: string | null;
  synced: string[];
  removed: string[];
}

function assertSafeFilename(filename: string): void {
  if (
    !filename ||
    filename.includes("/") ||
    filename.includes("\\") ||
    filename.includes("..") ||
    filename.includes("\0")
  ) {
    throw new Error(`Unsafe mod/plugin filename rejected: ${JSON.stringify(filename)}`);
  }
}

export interface LocalModScanItem {
  filename: string;
  size: number;
  sha256: string;
  modifiedAt: string;
  validJar: boolean;
}

export interface LocalModScanResult {
  folderName: "mods" | "plugins" | null;
  targetDir: string | null;
  items: LocalModScanItem[];
  warnings: string[];
}

export function getModsTargetFolderName(serverType: ServerType): "mods" | "plugins" | null {
  if (serverType === "paper") return "plugins";
  if (serverType === "fabric" || serverType === "forge") return "mods";
  return null;
}

async function hasZipMagicHeader(filePath: string): Promise<boolean> {
  try {
    const handle = await fsp.open(filePath, "r");
    try {
      const buf = Buffer.alloc(2);
      const { bytesRead } = await handle.read(buf, 0, 2, 0);
      return bytesRead === 2 && buf[0] === 0x50 && buf[1] === 0x4b; // "PK"
    } finally {
      await handle.close();
    }
  } catch {
    return false;
  }
}

/**
 * Automatically scans `<serverDir>/mods` (Fabric/Forge) or `<serverDir>/plugins` (Paper)
 * to discover installed `.jar` files, compute their SHA-256 hashes, and flag corrupted/empty jars.
 */
export async function scanLocalModsAndPlugins(
  serverDir: string,
  serverType: ServerType
): Promise<LocalModScanResult> {
  const folderName = getModsTargetFolderName(serverType);
  if (!folderName) {
    return { folderName: null, targetDir: null, items: [], warnings: [] };
  }

  const targetDir = path.join(serverDir, folderName);
  const warnings: string[] = [];
  const items: LocalModScanItem[] = [];

  if (fs.existsSync(targetDir)) {
    const entries = await fsp.readdir(targetDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".jar")) continue;
      const fullPath = path.join(targetDir, entry.name);
      const stat = await fsp.stat(fullPath);
      const validJar = stat.size > 0 && (await hasZipMagicHeader(fullPath));
      const { hash } = await computeFileHash(fullPath, "sha256");

      if (!validJar) {
        warnings.push(`${entry.name} is empty or not a valid .jar archive`);
      }

      items.push({
        filename: entry.name,
        size: stat.size,
        sha256: hash,
        modifiedAt: stat.mtime.toISOString(),
        validJar,
      });
    }
  }

  return { folderName, targetDir, items, warnings };
}

/**
 * Syncs configured mods/plugins into `<serverDir>/mods` (Fabric/Forge) or `<serverDir>/plugins` (Paper)
 * with strict SHA-256 hash verification, caching, and stale-jar removal.
 */
export async function syncModsAndPlugins(options: {
  serverDir: string;
  serverType: ServerType;
  mods: ModEntry[];
  cacheDir: string;
  fetchImpl?: typeof fetch;
}): Promise<SyncModsResult> {
  const folderName = getModsTargetFolderName(options.serverType);
  if (!folderName) {
    return { targetDir: null, synced: [], removed: [] };
  }

  const targetDir = path.join(options.serverDir, folderName);
  await fsp.mkdir(targetDir, { recursive: true });

  const expectedFiles = new Set<string>();
  const synced: string[] = [];

  for (const mod of options.mods) {
    assertSafeFilename(mod.filename);
    expectedFiles.add(mod.filename);

    const destPath = path.join(targetDir, mod.filename);
    const expectedHash = mod.sha256.toLowerCase();

    if (fs.existsSync(destPath)) {
      const existing = await computeFileHash(destPath, "sha256");
      if (existing.hash === expectedHash) {
        synced.push(mod.filename);
        continue;
      }
    }

    if (!mod.url) {
      throw new Error(
        `Mod/plugin "${mod.name}" (${mod.filename}) is missing or failed SHA-256 verification and has no download URL.`
      );
    }

    const cachedPath = path.join(options.cacheDir, "mods", expectedHash);
    await downloadAndVerifyFile({
      url: mod.url,
      destPath: cachedPath,
      algorithm: "sha256",
      expectedHash,
      fetchImpl: options.fetchImpl,
    });

    await fsp.copyFile(cachedPath, destPath);
    synced.push(mod.filename);
  }

  // Remove stale .jar files no longer in the approved mod/plugin list
  const removed: string[] = [];
  const existingEntries = await fsp.readdir(targetDir, { withFileTypes: true });
  for (const entry of existingEntries) {
    if (entry.isFile() && entry.name.endsWith(".jar") && !expectedFiles.has(entry.name)) {
      await fsp.rm(path.join(targetDir, entry.name), { force: true });
      removed.push(entry.name);
    }
  }

  return { targetDir, synced, removed };
}
