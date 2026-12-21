import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { parseNbtBuffer, TAG_COMPOUND, TAG_STRING, type NbtCompound } from "../storage/nbt.js";
import { discoverWorldFolders } from "../storage/world-bundle.js";

export function parseMcVersionParts(version: string): number[] | null {
  const cleaned = version.trim().replace(/^v/i, "");
  const match = /^(\d+)\.(\d+)(?:\.(\d+))?/.exec(cleaned);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)];
}

/**
 * Returns -1 if a < b, 0 if a == b, 1 if a > b.
 */
export function compareMcVersions(a: string, b: string): -1 | 0 | 1 | null {
  const pa = parseMcVersionParts(a);
  const pb = parseMcVersionParts(b);
  if (!pa || !pb) return null;
  for (let i = 0; i < 3; i++) {
    if (pa[i]! < pb[i]!) return -1;
    if (pa[i]! > pb[i]!) return 1;
  }
  return 0;
}

export async function readWorldMcVersion(worldDir: string): Promise<string | null> {
  const levelDat = path.join(worldDir, "level.dat");
  if (!fs.existsSync(levelDat)) return null;
  try {
    const parsed = parseNbtBuffer(await fsp.readFile(levelDat));
    const data = parsed.value["Data"]?.value as NbtCompound | undefined;
    const ver = data?.["Version"];
    if (ver && ver.type === TAG_COMPOUND) {
      const name = (ver.value as NbtCompound)["Name"];
      if (name && name.type === TAG_STRING) {
        return name.value as string;
      }
    }
    return null;
  } catch {
    return null;
  }
}

export interface VersionGuardResult {
  action: "fresh" | "same" | "upgraded_with_backup";
  currentVersion: string | null;
  targetVersion: string;
  backupPath: string | null;
}

/**
 * Prevents accidental Minecraft world downgrades (which corrupt chunks & items)
 * and ALWAYS creates a full local backup before upgrading a world to a newer MC version.
 */
export async function guardWorldVersionTransition(options: {
  serverDir: string;
  levelName?: string;
  targetMcVersion: string;
  backupsDir: string;
}): Promise<VersionGuardResult> {
  const levelName = options.levelName ?? "world";
  const worldDir = path.join(options.serverDir, levelName);
  const currentVersion = await readWorldMcVersion(worldDir);

  if (!currentVersion) {
    return {
      action: "fresh",
      currentVersion: null,
      targetVersion: options.targetMcVersion,
      backupPath: null,
    };
  }

  const cmp = compareMcVersions(options.targetMcVersion, currentVersion);
  if (cmp === null || cmp === 0) {
    return {
      action: "same",
      currentVersion,
      targetVersion: options.targetMcVersion,
      backupPath: null,
    };
  }

  if (cmp < 0) {
    throw new Error(
      `WORLD_DOWNGRADE_BLOCKED: Refusing to open Minecraft ${currentVersion} world with older server version ${options.targetMcVersion}. Downgrading a Minecraft world causes severe corruption.`
    );
  }

  // Upgrade detected (target > current) -> create full backup of all world folders FIRST
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupPath = path.join(
    path.resolve(options.backupsDir),
    `pre-upgrade-${currentVersion}-to-${options.targetMcVersion}-${stamp}-${crypto.randomBytes(4).toString("hex")}`
  );
  await fsp.mkdir(backupPath, { recursive: true });

  const folders = discoverWorldFolders(options.serverDir, levelName);
  for (const folder of folders) {
    await fsp.cp(path.join(options.serverDir, folder), path.join(backupPath, folder), {
      recursive: true,
      preserveTimestamps: true,
      filter: (src) => path.basename(src) !== "session.lock",
    });
  }

  return {
    action: "upgraded_with_backup",
    currentVersion,
    targetVersion: options.targetMcVersion,
    backupPath,
  };
}
