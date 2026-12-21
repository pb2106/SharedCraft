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
  folderLayout: "vanilla_standard";
}

/**
 * Validates a local Minecraft Java single-player save directory:
 * - Must contain a readable GZIP NBT `level.dat` with a `Data` compound
 * - Must contain a `region/` directory
 * - Inspects `Data.Version.Name`, `Data.Player`, and dimension subfolders (`DIM-1`, `DIM1`)
 */
export async function validateSinglePlayerWorld(worldDir: string): Promise<ValidatedWorldInfo> {
  const resolved = path.resolve(worldDir);
  const levelDatPath = path.join(resolved, "level.dat");
  const regionDir = path.join(resolved, "region");

  if (!fs.existsSync(levelDatPath)) {
    throw new Error(`Invalid Minecraft world: missing level.dat in ${resolved}`);
  }
  if (!fs.existsSync(regionDir) || !fs.statSync(regionDir).isDirectory()) {
    throw new Error(`Invalid Minecraft world: missing region/ directory in ${resolved}`);
  }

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
  const hasSinglePlayerData = Boolean(playerTag && playerTag.type === TAG_COMPOUND);

  const dimensions = ["overworld"];
  if (fs.existsSync(path.join(resolved, "DIM-1"))) dimensions.push("nether (DIM-1)");
  if (fs.existsSync(path.join(resolved, "DIM1"))) dimensions.push("the_end (DIM1)");

  return {
    worldDir: resolved,
    mcVersion,
    hasSinglePlayerData,
    dimensions,
    folderLayout: "vanilla_standard",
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
 * Maps a single-player world's `Data.Player` NBT compound from `level.dat` into
 * `<stagedWorldDir>/playerdata/<offlinePlayerUuid(ownerName)>.dat` so the owner keeps
 * their exact inventory, ender chest, position, dimension, XP, and attributes on an offline server.
 * Also maps single-player `advancements/` and `stats/` JSON files if present.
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

  let playerDataFile: string | null = null;

  if (playerTag && playerTag.type === TAG_COMPOUND) {
    const playerDataDir = path.join(stagedWorldDir, "playerdata");
    await fsp.mkdir(playerDataDir, { recursive: true });
    playerDataFile = path.join(playerDataDir, `${offlineUuid}.dat`);
    const playerNbt = writeGzippedNbt("", playerTag.value as NbtCompound);
    await fsp.writeFile(playerDataFile, playerNbt);
  }

  // Carry over advancements & stats if single-player folder has a single UUID JSON file
  for (const sub of ["advancements", "stats"]) {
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
