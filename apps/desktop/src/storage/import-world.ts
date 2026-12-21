import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { offlinePlayerUuid } from "@sharedcraft/shared";
import type { CoordinatorClient } from "../server/session.js";
import { resumableUpload, type TransferProgress } from "./drive-client.js";
import { parseNbtBuffer, TAG_COMPOUND, TAG_STRING, writeGzippedNbt, type NbtCompound } from "./nbt.js";
import { zipWorldBundle } from "./world-bundle.js";

export interface ValidatedWorldInfo {
  worldDir: string;
  mcVersion: string | null;
  hasSinglePlayerData: boolean;
  dimensions: string[];
  folderLayout: "vanilla_standard" | "modern_26";
}

/**
 * Validates a local Minecraft Java single-player save directory:
 * - Must contain a readable GZIP NBT `level.dat` with a `Data` compound
 * - Supports BOTH classic (`region/`, `playerdata/`) and modern MC 26.x (`dimensions/minecraft/overworld/region/`, `players/data/`) layouts
 * - Inspects `Data.Version.Name`, `Data.Player`, and dimension subfolders
 */
export async function validateSinglePlayerWorld(worldDir: string): Promise<ValidatedWorldInfo> {
  const resolved = path.resolve(worldDir);
  const levelDatPath = path.join(resolved, "level.dat");
  const classicRegionDir = path.join(resolved, "region");
  const modernRegionDir = path.join(resolved, "dimensions", "minecraft", "overworld", "region");
  const modernDimensionsDir = path.join(resolved, "dimensions");

  if (!fs.existsSync(levelDatPath)) {
    throw new Error(`Invalid Minecraft world: missing level.dat in ${resolved}`);
  }

  const hasClassicRegion = fs.existsSync(classicRegionDir) && fs.statSync(classicRegionDir).isDirectory();
  const hasModernRegion =
    (fs.existsSync(modernRegionDir) && fs.statSync(modernRegionDir).isDirectory()) ||
    (fs.existsSync(modernDimensionsDir) && fs.statSync(modernDimensionsDir).isDirectory());

  if (!hasClassicRegion && !hasModernRegion) {
    throw new Error(
      `Invalid Minecraft world: missing region/ or dimensions/ directory in ${resolved}`
    );
  }

  const folderLayout: ValidatedWorldInfo["folderLayout"] = hasModernRegion
    ? "modern_26"
    : "vanilla_standard";

  const rawLevel = await fsp.readFile(levelDatPath);
  const parsed = parseNbtBuffer(rawLevel);
  const dataTag = parsed.value["Data"];
  if (!dataTag || dataTag.type !== TAG_COMPOUND) {
    throw new Error("Invalid level.dat: missing Data compound");
  }
  const dataComp = dataTag.value as NbtCompound;

  let mcVersion: string | null = null;
  const versionTag = dataComp["Version"];
  if (versionTag && versionTag.type === TAG_COMPOUND) {
    const nameTag = (versionTag.value as NbtCompound)["Name"];
    if (nameTag && nameTag.type === TAG_STRING) {
      mcVersion = nameTag.value as string;
    }
  }

  const playerTag = dataComp["Player"];
  const modernPlayerDataDir = path.join(resolved, "players", "data");
  const hasModernPlayerFile =
    fs.existsSync(modernPlayerDataDir) &&
    (await fsp.readdir(modernPlayerDataDir)).some((f) => f.endsWith(".dat"));
  const hasSinglePlayerData = Boolean(
    (playerTag && playerTag.type === TAG_COMPOUND) || hasModernPlayerFile
  );

  const dimensions = ["overworld"];
  if (
    fs.existsSync(path.join(resolved, "DIM-1")) ||
    fs.existsSync(path.join(resolved, "dimensions", "minecraft", "the_nether"))
  ) {
    dimensions.push("nether");
  }
  if (
    fs.existsSync(path.join(resolved, "DIM1")) ||
    fs.existsSync(path.join(resolved, "dimensions", "minecraft", "the_end"))
  ) {
    dimensions.push("the_end");
  }

  return {
    worldDir: resolved,
    mcVersion,
    hasSinglePlayerData,
    dimensions,
    folderLayout,
  };
}

async function copyDirExcludingSessionLock(src: string, dest: string): Promise<void> {
  await fsp.mkdir(dest, { recursive: true });
  const entries = await fsp.readdir(src, { withFileTypes: true });
  for (const e of entries) {
    if (e.name === "session.lock") continue;
    const s = path.join(src, e.name);
    const d = path.join(dest, e.name);
    if (e.isDirectory()) {
      await copyDirExcludingSessionLock(s, d);
    } else if (e.isFile()) {
      await fsp.copyFile(s, d);
    }
  }
}

/**
 * Maps a single-player world's owner inventory/position/advancements/stats to
 * `offlinePlayerUuid(ownerMinecraftName)` for both:
 * - Classic layout (<=1.21.x): `playerdata/<uuid>.dat`, `advancements/<uuid>.json`, `stats/<uuid>.json`
 * - Modern 26.x layout: `players/data/<uuid>.dat`, `players/advancements/<uuid>.json`, `players/stats/<uuid>.json`
 */
export async function mapSinglePlayerInventoryToOfflineUuid(
  stagedWorldDir: string,
  ownerMinecraftName: string
): Promise<{ offlineUuid: string; playerDataFile: string | null }> {
  const offlineUuid = offlinePlayerUuid(ownerMinecraftName);
  const levelDatPath = path.join(stagedWorldDir, "level.dat");
  const parsed = parseNbtBuffer(await fsp.readFile(levelDatPath));
  const dataComp = parsed.value["Data"]?.value as NbtCompound | undefined;
  const playerTag = dataComp?.["Player"];

  const isModernLayout =
    fs.existsSync(path.join(stagedWorldDir, "players")) ||
    fs.existsSync(path.join(stagedWorldDir, "dimensions"));

  const playerDataDir = isModernLayout
    ? path.join(stagedWorldDir, "players", "data")
    : path.join(stagedWorldDir, "playerdata");

  let playerDataFile: string | null = null;
  const targetPlayerDat = path.join(playerDataDir, `${offlineUuid}.dat`);

  if (playerTag && playerTag.type === TAG_COMPOUND) {
    await fsp.mkdir(playerDataDir, { recursive: true });
    const playerNbt = writeGzippedNbt("", playerTag.value as NbtCompound);
    await fsp.writeFile(targetPlayerDat, playerNbt);
    playerDataFile = targetPlayerDat;
  } else if (fs.existsSync(playerDataDir)) {
    // In MC 26.x single-player, player data may already live in players/data/<onlineUuid>.dat
    const datFiles = (await fsp.readdir(playerDataDir)).filter((f) => f.endsWith(".dat"));
    if (datFiles.length === 1 && !fs.existsSync(targetPlayerDat)) {
      await fsp.copyFile(path.join(playerDataDir, datFiles[0]!), targetPlayerDat);
      playerDataFile = targetPlayerDat;
    }
  }

  // Carry over advancements & stats if a single UUID JSON file exists
  const subDirs = isModernLayout
    ? [path.join("players", "advancements"), path.join("players", "stats")]
    : ["advancements", "stats"];

  for (const sub of subDirs) {
    const subDir = path.join(stagedWorldDir, sub);
    if (!fs.existsSync(subDir)) continue;
    const jsonFiles = (await fsp.readdir(subDir)).filter((f) => f.endsWith(".json"));
    const targetFile = path.join(subDir, `${offlineUuid}.json`);
    if (jsonFiles.length === 1 && !fs.existsSync(targetFile)) {
      await fsp.copyFile(path.join(subDir, jsonFiles[0]!), targetFile);
    }
  }

  return { offlineUuid, playerDataFile };
}

export interface ImportSinglePlayerOptions {
  sourceWorldDir: string;
  ownerMinecraftName: string;
  coordinator: CoordinatorClient;
  hostAddress: string;
  backupsDir: string;
  tempDir: string;
  driveUploadBaseUrl?: string;
  fetchImpl?: typeof fetch;
  onProgress?: (progress: TransferProgress) => void;
}

export interface ImportSinglePlayerResult {
  committedVersion: number;
  fileId: string;
  sha256: string;
  size: number;
  backupPath: string;
  offlineUuid: string;
  mcVersion: string | null;
}

/**
 * Full Import Wizard:
 * 1. Validate single-player world (`level.dat` NBT + `region/`).
 * 2. Back up the original world to `backupsDir` before touching anything.
 * 3. Copy into staging folder (`world/`), map single-player inventory to owner's offline UUID.
 * 4. Acquire lock, ensure coordinator has NO existing versions (must be version 1!),
 *    zip, upload to Drive, commit as version 1, and release lock.
 */
export async function importSinglePlayerWorld(
  options: ImportSinglePlayerOptions
): Promise<ImportSinglePlayerResult> {
  // 1. Validate
  const info = await validateSinglePlayerWorld(options.sourceWorldDir);

  // 2. Back up original single-player save first (NEVER overwrite/modify user's original save)
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupPath = path.join(
    path.resolve(options.backupsDir),
    `import-backup-${stamp}-${crypto.randomBytes(4).toString("hex")}`
  );
  await copyDirExcludingSessionLock(info.worldDir, backupPath);

  // 3. Stage as `world/` and map single-player inventory to offline UUID
  const stageRoot = path.join(
    path.resolve(options.tempDir),
    `import-stage-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`
  );
  const stagedWorldDir = path.join(stageRoot, "world");
  const zipPath = `${stageRoot}.zip`;

  let acquiredEpoch: number | null = null;

  try {
    await copyDirExcludingSessionLock(info.worldDir, stagedWorldDir);
    const { offlineUuid } = await mapSinglePlayerInventoryToOfflineUuid(
      stagedWorldDir,
      options.ownerMinecraftName
    );

    // 4. Acquire lock and verify no versions exist yet
    const joinRes = await options.coordinator.join(options.hostAddress);
    if (joinRes.role !== "host" || !joinRes.lock) {
      throw new Error("Cannot import world while another host holds the lock.");
    }
    acquiredEpoch = joinRes.lock.epoch;

    if (joinRes.latest !== null) {
      throw new Error(
        `Cannot import as version 1: coordinator already has version v${joinRes.latest.version}.`
      );
    }

    const bundle = await zipWorldBundle(stageRoot, zipPath, "world");
    const upToken = await options.coordinator.getDriveToken("upload", acquiredEpoch);
    const uploaded = await resumableUpload({
      zipPath: bundle.zipPath,
      fileName: `sharedcraft-import-v1-${Date.now()}.zip`,
      folderId: upToken.folderId,
      accessToken: upToken.accessToken,
      expectedSha256: bundle.sha256,
      uploadBaseUrl: options.driveUploadBaseUrl,
      onProgress: options.onProgress,
      fetchImpl: options.fetchImpl,
    });

    const committed = await options.coordinator.commit({
      epoch: acquiredEpoch,
      parent: 0,
      fileId: uploaded.fileId,
      sha256: uploaded.sha256,
      size: uploaded.size,
    });

    await options.coordinator.release(acquiredEpoch, "end_session");
    acquiredEpoch = null;

    return {
      committedVersion: committed.version,
      fileId: uploaded.fileId,
      sha256: uploaded.sha256,
      size: uploaded.size,
      backupPath,
      offlineUuid,
      mcVersion: info.mcVersion,
    };
  } finally {
    if (acquiredEpoch !== null) {
      await options.coordinator.release(acquiredEpoch, "end_session").catch(() => {});
    }
    await fsp.rm(stageRoot, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(zipPath, { force: true }).catch(() => {});
  }
}
