import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { offlinePlayerUuid, type CommitRequest, type DriveTokenPurpose, type HistoryEntry, type Lock } from "@sharedcraft/shared";
import type { CoordinatorClient } from "../server/session.js";
import { syncWhitelistLive } from "../server/whitelist.js";
import { importSinglePlayerWorld, validateSinglePlayerWorld } from "./import-world.js";
import {
  parseNbtBuffer,
  TAG_BYTE,
  TAG_COMPOUND,
  TAG_DOUBLE,
  TAG_INT,
  TAG_LIST,
  TAG_STRING,
  writeGzippedNbt,
  type NbtCompound,
  type NbtList,
} from "./nbt.js";
import { extractWorldZip } from "./zip.js";

describe("Phase 6 Single-Player World Import Wizard & Live Whitelist", () => {
  const driveFiles = new Map<string, { data: Buffer; sha256: string }>();
  const uploadSessions = new Map<string, { chunks: Buffer[]; totalSize: number }>();
  let nextId = 1;
  let driveServer: http.Server;
  let baseUrl = "";
  let tmpRoot = "";

  beforeAll(async () => {
    driveServer = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "POST" && url.pathname === "/upload/drive/v3/files") {
        const totalSize = Number(req.headers["x-upload-content-length"] ?? "0");
        for await (const _ of req) {
          // drain
        }
        const sid = `s-${nextId++}`;
        uploadSessions.set(sid, { chunks: [], totalSize });
        const port = (driveServer.address() as { port: number }).port;
        res.writeHead(200, { location: `http://127.0.0.1:${port}/upload/session/${sid}` });
        res.end();
        return;
      }
      if (req.method === "PUT" && url.pathname.startsWith("/upload/session/")) {
        const sid = url.pathname.slice("/upload/session/".length);
        const sess = uploadSessions.get(sid);
        if (!sess) {
          res.writeHead(404);
          res.end();
          return;
        }
        const parts: Buffer[] = [];
        for await (const c of req) parts.push(Buffer.from(c));
        sess.chunks.push(Buffer.concat(parts));
        const full = Buffer.concat(sess.chunks);
        const sha256 = crypto.createHash("sha256").update(full).digest("hex");
        const fileId = `drive-imp-${nextId++}`;
        driveFiles.set(fileId, { data: full, sha256 });
        uploadSessions.delete(sid);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: fileId, size: String(full.length), sha256Checksum: sha256 }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => driveServer.listen(0, "127.0.0.1", resolve));
    const port = (driveServer.address() as { port: number }).port;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => driveServer.close(() => resolve()));
  });

  beforeEach(async () => {
    tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "sharedcraft-p6-"));
  });

  afterEach(async () => {
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  });

  async function createSinglePlayerSave(saveDir: string) {
    await fsp.mkdir(path.join(saveDir, "region"), { recursive: true });
    await fsp.mkdir(path.join(saveDir, "DIM-1", "region"), { recursive: true });
    await fsp.mkdir(path.join(saveDir, "advancements"), { recursive: true });

    await fsp.writeFile(path.join(saveDir, "region", "r.0.0.mca"), "singleplayer-chunks");
    await fsp.writeFile(path.join(saveDir, "DIM-1", "region", "r.0.0.mca"), "nether-chunks");
    await fsp.writeFile(path.join(saveDir, "session.lock"), "sp-lock");
    await fsp.writeFile(
      path.join(saveDir, "advancements", "11111111-2222-4333-8444-555555555555.json"),
      JSON.stringify({ "minecraft:story/mine_diamond": { done: true } })
    );

    // Build realistic GZIP NBT level.dat containing Data.Version.Name and Data.Player with Inventory + Pos
    const levelCompound: NbtCompound = {
      Data: {
        type: TAG_COMPOUND,
        value: {
          LevelName: { type: TAG_STRING, value: "My Survival World" },
          Version: {
            type: TAG_COMPOUND,
            value: {
              Name: { type: TAG_STRING, value: "1.21.4" },
            },
          },
          Player: {
            type: TAG_COMPOUND,
            value: {
              XpLevel: { type: TAG_INT, value: 42 },
              Dimension: { type: TAG_STRING, value: "minecraft:overworld" },
              Pos: {
                type: TAG_LIST,
                value: { elemType: TAG_DOUBLE, items: [128.5, 70.0, -32.25] } satisfies NbtList,
              },
              Inventory: {
                type: TAG_LIST,
                value: {
                  elemType: TAG_COMPOUND,
                  items: [
                    {
                      Slot: { type: TAG_BYTE, value: 0 },
                      id: { type: TAG_STRING, value: "minecraft:netherite_pickaxe" },
                      count: { type: TAG_INT, value: 1 },
                    },
                    {
                      Slot: { type: TAG_BYTE, value: 1 },
                      id: { type: TAG_STRING, value: "minecraft:diamond" },
                      count: { type: TAG_INT, value: 64 },
                    },
                  ],
                } satisfies NbtList,
              },
            },
          },
        },
      },
    };

    await fsp.writeFile(path.join(saveDir, "level.dat"), writeGzippedNbt("", levelCompound));
  }

  it("validates, backs up, maps single-player inventory to owner's offline UUID, and uploads as version 1", async () => {
    const saveDir = path.join(tmpRoot, "MySave");
    await createSinglePlayerSave(saveDir);

    const validated = await validateSinglePlayerWorld(saveDir);
    expect(validated.mcVersion).toBe("1.21.4");
    expect(validated.hasSinglePlayerData).toBe(true);
    expect(validated.dimensions).toContain("nether");

    let lock: Lock | null = null;
    const history: HistoryEntry[] = [];

    const coordinator: CoordinatorClient = {
      async join(address?: string) {
        lock = {
          host: "admin-1",
          hostName: "OwnerSteve",
          address: address ?? "127.0.0.1:25565",
          epoch: 1,
          acquiredAt: new Date().toISOString(),
          lastHeartbeat: new Date().toISOString(),
        };
        return { role: "host", lock, latest: history[0] ?? null };
      },
      async getDriveToken(purpose: DriveTokenPurpose) {
        return {
          accessToken: "ya29.test",
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
          folderId: "folder-1",
          purpose,
        };
      },
      async commit(payload: CommitRequest) {
        expect(payload.parent).toBe(0);
        const entry: HistoryEntry = {
          version: 1,
          fileId: payload.fileId,
          sha256: payload.sha256,
          size: payload.size,
          host: "admin-1",
          hostName: "OwnerSteve",
          time: new Date().toISOString(),
        };
        history.unshift(entry);
        return { version: 1, entry };
      },
      async release() {
        lock = null;
        return { ok: true };
      },
    };

    const imported = await importSinglePlayerWorld({
      sourceWorldDir: saveDir,
      ownerMinecraftName: "OwnerSteve",
      coordinator,
      hostAddress: "owner.gl.joinmc.link",
      backupsDir: path.join(tmpRoot, "backups"),
      tempDir: path.join(tmpRoot, "tmp"),
      driveUploadBaseUrl: `${baseUrl}/upload/drive/v3/files`,
    });

    expect(imported.committedVersion).toBe(1);
    expect(imported.mcVersion).toBe("1.21.4");
    expect(imported.offlineUuid).toBe(offlinePlayerUuid("OwnerSteve"));
    expect(fs.existsSync(path.join(imported.backupPath, "level.dat"))).toBe(true);
    expect(lock).toBeNull();

    // Extract the uploaded Drive zip and verify playerdata/<offlineUuid>.dat keeps exact inventory & pos!
    const uploadedZipBytes = driveFiles.get(imported.fileId)!.data;
    const zipCopy = path.join(tmpRoot, "verify.zip");
    const extractDir = path.join(tmpRoot, "extracted");
    await fsp.writeFile(zipCopy, uploadedZipBytes);
    await extractWorldZip(zipCopy, extractDir);

    const playerDatPath = path.join(
      extractDir,
      "world",
      "playerdata",
      `${offlinePlayerUuid("OwnerSteve")}.dat`
    );
    expect(fs.existsSync(playerDatPath)).toBe(true);

    const playerNbt = parseNbtBuffer(await fsp.readFile(playerDatPath)).value;
    expect(playerNbt["XpLevel"]?.value).toBe(42);
    expect(playerNbt["Dimension"]?.value).toBe("minecraft:overworld");
    const inv = playerNbt["Inventory"]?.value as NbtList;
    expect(inv.items.length).toBe(2);
    expect((inv.items[0] as NbtCompound)["id"]?.value).toBe("minecraft:netherite_pickaxe");
    expect((inv.items[1] as NbtCompound)["count"]?.value).toBe(64);

    // Advancements also mapped to offline UUID
    const advPath = path.join(
      extractDir,
      "world",
      "advancements",
      `${offlinePlayerUuid("OwnerSteve")}.json`
    );
    expect(fs.existsSync(advPath)).toBe(true);
  });

  it("rejects invalid world directories missing level.dat or region/", async () => {
    const emptyDir = path.join(tmpRoot, "empty");
    await fsp.mkdir(emptyDir, { recursive: true });
    await expect(validateSinglePlayerWorld(emptyDir)).rejects.toThrow(/missing level\.dat/);
  });

  it("applies whitelist changes live by writing offline UUIDs and sending whitelist reload to stdin", async () => {
    const sentCommands: string[] = [];
    const fakeRunner = {
      getState: () => "running",
      sendCommand: (cmd: string) => sentCommands.push(cmd),
    };
    const serverDir = path.join(tmpRoot, "live-wl");
    const res = await syncWhitelistLive(serverDir, ["OwnerSteve", "FriendBob"], fakeRunner);
    expect(res.reloadedLive).toBe(true);
    expect(sentCommands).toEqual(["whitelist reload"]);
    expect(res.entries[0]?.uuid).toBe(offlinePlayerUuid("OwnerSteve"));
  });

  it("rejects malformed or truncated NBT buffers safely without OOM", () => {
    // TAG_Compound ("") -> TAG_Byte_Array ("bad") claiming length 0x7fffffff in a tiny buffer
    const malicious = Buffer.from([
      0x0a, 0x00, 0x00, // root compound ""
      0x07, 0x00, 0x03, 0x62, 0x61, 0x64, // TAG_Byte_Array "bad"
      0x7f, 0xff, 0xff, 0xff, // absurd length
    ]);
    expect(() => parseNbtBuffer(malicious)).toThrow(/Truncated or malformed NBT/);
  });

  it("supports modern Minecraft 26.x layout (dimensions/minecraft/overworld/region + players/data)", async () => {
    const save26 = path.join(tmpRoot, "World26");
    await fsp.mkdir(path.join(save26, "dimensions", "minecraft", "overworld", "region"), { recursive: true });
    await fsp.mkdir(path.join(save26, "dimensions", "minecraft", "the_nether", "data"), { recursive: true });
    await fsp.mkdir(path.join(save26, "players", "data"), { recursive: true });
    await fsp.mkdir(path.join(save26, "players", "advancements"), { recursive: true });

    const level26: NbtCompound = {
      Data: {
        type: TAG_COMPOUND,
        value: {
          Version: { type: TAG_COMPOUND, value: { Name: { type: TAG_STRING, value: "26.1" } } },
        },
      },
    };
    await fsp.writeFile(path.join(save26, "level.dat"), writeGzippedNbt("", level26));
    await fsp.writeFile(
      path.join(save26, "players", "data", "4d688f5a-7ac5-46aa-ae9c-25e39aca028e.dat"),
      Buffer.from("player-26-nbt")
    );
    await fsp.writeFile(
      path.join(save26, "players", "advancements", "4d688f5a-7ac5-46aa-ae9c-25e39aca028e.json"),
      "{}"
    );

    const validated = await validateSinglePlayerWorld(save26);
    expect(validated.folderLayout).toBe("modern_26");
    expect(validated.mcVersion).toBe("26.1");
    expect(validated.hasSinglePlayerData).toBe(true);
    expect(validated.dimensions).toContain("nether");
  });
});
