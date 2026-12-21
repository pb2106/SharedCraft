import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { CommitRequest, DriveTokenPurpose, HistoryEntry, Lock } from "@sharedcraft/shared";
import { parseServerProperties, writeEulaFile, writeServerProperties } from "./config.js";
import { detectSystemJava, mapPlatformForAdoptium, parseJavaMajorVersion } from "./java.js";
import { MinecraftServerRunner, parseServerLogLine } from "./runner.js";
import { HostSessionManager, type CoordinatorClient } from "./session.js";
import { VanillaServerAdapter } from "./vanilla.js";

/**
 * Minimal in-memory Coordinator + Mock Drive HTTP server for full PC A -> PC B Phase 3 acceptance test.
 */
function createTestInfra() {
  const driveFiles = new Map<string, { data: Buffer; sha256: string }>();
  const uploadSessions = new Map<string, { chunks: Buffer[]; totalSize: number }>();
  let nextId = 1;

  let lock: Lock | null = null;
  let epoch = 0;
  let history: HistoryEntry[] = [];

  const driveServer = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");

    // Mock Mojang manifest & jar endpoints too
    if (req.method === "GET" && url.pathname === "/mojang/manifest.json") {
      const addr = driveServer.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      const versionJson = JSON.stringify({
        id: "1.21.4",
        javaVersion: { majorVersion: 21 },
        downloads: {
          server: {
            url: `http://127.0.0.1:${port}/mojang/server.jar`,
            sha1: crypto.createHash("sha1").update("fake-vanilla-server-jar-bytes").digest("hex"),
            size: 29,
          },
        },
      });
      const versionSha1 = crypto.createHash("sha1").update(versionJson, "utf8").digest("hex");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          latest: { release: "1.21.4", snapshot: "1.21.4" },
          versions: [
            {
              id: "1.21.4",
              type: "release",
              url: `http://127.0.0.1:${port}/mojang/1.21.4.json`,
              sha1: versionSha1,
            },
          ],
        })
      );
      return;
    }

    if (req.method === "GET" && url.pathname === "/mojang/1.21.4.json") {
      const addr = driveServer.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "1.21.4",
          javaVersion: { majorVersion: 21 },
          downloads: {
            server: {
              url: `http://127.0.0.1:${port}/mojang/server.jar`,
              sha1: crypto.createHash("sha1").update("fake-vanilla-server-jar-bytes").digest("hex"),
              size: 29,
            },
          },
        })
      );
      return;
    }

    if (req.method === "GET" && url.pathname === "/mojang/server.jar") {
      res.writeHead(200, { "content-type": "application/java-archive" });
      res.end("fake-vanilla-server-jar-bytes");
      return;
    }

    // Mock Google Drive resumable upload init
    if (req.method === "POST" && url.pathname === "/upload/drive/v3/files") {
      const totalSize = Number(req.headers["x-upload-content-length"] ?? "0");
      for await (const _ of req) {
        // drain
      }
      const sessId = `s-${nextId++}`;
      uploadSessions.set(sessId, { chunks: [], totalSize });
      const addr = driveServer.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      res.writeHead(200, { location: `http://127.0.0.1:${port}/upload/session/${sessId}` });
      res.end();
      return;
    }

    // Mock Google Drive resumable upload chunk
    if (req.method === "PUT" && url.pathname.startsWith("/upload/session/")) {
      const sessId = url.pathname.slice("/upload/session/".length);
      const sess = uploadSessions.get(sessId);
      if (!sess) {
        res.writeHead(404);
        res.end();
        return;
      }
      const parts: Buffer[] = [];
      for await (const c of req) parts.push(Buffer.from(c));
      sess.chunks.push(Buffer.concat(parts));
      const full = Buffer.concat(sess.chunks);
      if (full.length < sess.totalSize) {
        res.writeHead(308, { range: `bytes=0-${full.length - 1}` });
        res.end();
        return;
      }
      const sha256 = crypto.createHash("sha256").update(full).digest("hex");
      const fileId = `drive-v-${nextId++}`;
      driveFiles.set(fileId, { data: full, sha256 });
      uploadSessions.delete(sessId);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: fileId, size: String(full.length), sha256Checksum: sha256 }));
      return;
    }

    // Mock Google Drive download
    if (req.method === "GET" && url.pathname.startsWith("/drive/v3/files/")) {
      const fileId = url.pathname.slice("/drive/v3/files/".length);
      const f = driveFiles.get(fileId);
      if (!f) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, {
        "content-type": "application/zip",
        "content-length": String(f.data.length),
      });
      res.end(f.data);
      return;
    }

    res.writeHead(404);
    res.end();
  });

  function makeCoordinator(hostId: string, hostName: string): CoordinatorClient {
    return {
      async join(address?: string) {
        if (lock && lock.host !== hostId) {
          return { role: "guest", lock, latest: history[0] ?? null };
        }
        epoch++;
        const now = new Date().toISOString();
        lock = {
          host: hostId,
          hostName,
          address: address ?? "127.0.0.1:25565",
          epoch,
          acquiredAt: now,
          lastHeartbeat: now,
        };
        return { role: "host", lock, latest: history[0] ?? null };
      },
      async getDriveToken(purpose: DriveTokenPurpose, reqEpoch?: number) {
        if (purpose === "upload" && (!lock || lock.host !== hostId || lock.epoch !== reqEpoch)) {
          throw new Error("Only active host can upload");
        }
        return {
          accessToken: "ya29.test",
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
          folderId: "folder-1",
          purpose,
        };
      },
      async commit(payload: CommitRequest) {
        if (!lock || lock.host !== hostId || lock.epoch !== payload.epoch) {
          throw new Error("Lock lost");
        }
        const latestVer = history[0]?.version ?? 0;
        if (payload.parent !== latestVer) {
          throw new Error("Parent mismatch");
        }
        const entry: HistoryEntry = {
          version: latestVer + 1,
          fileId: payload.fileId,
          sha256: payload.sha256,
          size: payload.size,
          host: hostId,
          hostName,
          time: new Date().toISOString(),
        };
        history.unshift(entry);
        return { version: entry.version, entry };
      },
      async release(reqEpoch: number) {
        if (!lock || lock.host !== hostId || lock.epoch !== reqEpoch) {
          throw new Error("Lock lost");
        }
        lock = null;
        return { ok: true };
      },
    };
  }

  return { driveServer, makeCoordinator, getHistory: () => history, getLock: () => lock };
}

describe("Phase 3 Server Runner", () => {
  const infra = createTestInfra();
  let baseUrl = "";
  let tmpRoot = "";

  beforeAll(async () => {
    await new Promise<void>((resolve) => infra.driveServer.listen(0, "127.0.0.1", resolve));
    const addr = infra.driveServer.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => infra.driveServer.close(() => resolve()));
  });

  beforeEach(async () => {
    tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "sharedcraft-p3-"));
  });

  afterEach(async () => {
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  });

  it("downloads Vanilla server.jar from Mojang manifest v2 and verifies its SHA-1 hash", async () => {
    const adapter = new VanillaServerAdapter(`${baseUrl}/mojang/manifest.json`);
    const prepared = await adapter.prepareServer({
      serverDir: path.join(tmpRoot, "server"),
      cacheDir: path.join(tmpRoot, "cache"),
      mcVersion: "1.21.4",
    });

    expect(prepared.javaMajorVersion).toBe(21);
    expect(prepared.launchArgs).toEqual(["-jar", "server.jar", "nogui"]);
    expect(await fsp.readFile(prepared.jarPath, "utf8")).toBe("fake-vanilla-server-jar-bytes");
  });

  it("parses Java major versions and maps OS/CPU platforms for Adoptium", async () => {
    expect(parseJavaMajorVersion('openjdk version "21.0.5" 2024-10-15')).toBe(21);
    expect(parseJavaMajorVersion('openjdk version "17.0.21" 2026-10-20')).toBe(17);
    expect(parseJavaMajorVersion('java version "1.8.0_402"')).toBe(8);
    expect(parseJavaMajorVersion("not java")).toBeNull();

    expect(mapPlatformForAdoptium("win32", "x64")).toEqual({ os: "windows", arch: "x64" });
    expect(mapPlatformForAdoptium("darwin", "arm64")).toEqual({ os: "mac", arch: "aarch64" });
    expect(mapPlatformForAdoptium("darwin", "x64")).toEqual({ os: "mac", arch: "x64" });
    expect(mapPlatformForAdoptium("linux", "x64")).toEqual({ os: "linux", arch: "x64" });

    // Local system check (this machine has Temurin JDK 17)
    const detected = await detectSystemJava(17);
    if (detected) {
      expect(detected.majorVersion).toBeGreaterThanOrEqual(17);
    }
  });

  it("enforces explicit EULA acceptance and locked server.properties invariants", async () => {
    const serverDir = path.join(tmpRoot, "cfg");
    await expect(writeEulaFile(serverDir, false)).rejects.toThrow(/EULA_NOT_ACCEPTED/);

    const eulaPath = await writeEulaFile(serverDir, true);
    expect(await fsp.readFile(eulaPath, "utf8")).toContain("eula=true");

    // Attempt to override security invariants via customProperties -> invariants MUST win
    const propsPath = await writeServerProperties(serverDir, {
      customProperties: {
        "server-ip": "0.0.0.0",
        "server-port": "25565",
        "online-mode": "true",
        "white-list": "false",
        difficulty: "hard",
      },
    });
    const parsed = parseServerProperties(await fsp.readFile(propsPath, "utf8"));
    expect(parsed["server-ip"]).toBe("127.0.0.1");
    expect(parsed["server-port"]).toBe("25566");
    expect(parsed["online-mode"]).toBe("false");
    expect(parsed["white-list"]).toBe("true");
    expect(parsed["enforce-whitelist"]).toBe("true");
    expect(parsed["difficulty"]).toBe("hard");
  });

  it("controls server via stdin and parses readiness, save, and fatal error lines", async () => {
    expect(parseServerLogLine('[12:00:01] [Server thread/INFO]: Done (3.412s)! For help, type "help"').type).toBe(
      "ready"
    );
    expect(parseServerLogLine("[12:00:05] [Server thread/INFO]: Saved the game").type).toBe("saved");
    expect(parseServerLogLine("[12:00:01] [Server thread/WARN]: **** FAILED TO BIND TO PORT!").code).toBe(
      "PORT_IN_USE"
    );

    // Run a tiny Node process simulating Minecraft stdout/stdin lifecycle
    const fakeScript = path.join(tmpRoot, "fake-mc.mjs");
    await fsp.writeFile(
      fakeScript,
      `
      import readline from "node:readline";
      console.log('[00:00:00] [Server thread/INFO]: Starting minecraft server version 1.21.4');
      console.log('[00:00:01] [Server thread/INFO]: Done (0.500s)! For help, type "help"');
      const rl = readline.createInterface({ input: process.stdin });
      rl.on("line", (line) => {
        if (line.trim() === "save-all") {
          console.log("[00:00:02] [Server thread/INFO]: Saved the game");
        } else if (line.trim() === "stop") {
          console.log("[00:00:03] [Server thread/INFO]: Stopping the server");
          process.exit(0);
        }
      });
      `,
      "utf8"
    );

    const runner = new MinecraftServerRunner();
    let sawSaved = false;
    runner.on("saved", () => {
      sawSaved = true;
    });

    await runner.start({ command: process.execPath, args: [fakeScript], cwd: tmpRoot });
    expect(runner.getState()).toBe("running");

    runner.sendCommand("save-all");
    await new Promise((r) => setTimeout(r, 100));
    expect(sawSaved).toBe(true);

    const exit = await runner.stop();
    expect(exit.code).toBe(0);
    expect(runner.getState()).toBe("stopped");
  });

  it("full acceptance: PC A Start -> play (blocks/inventory/dimensions) -> Stop -> PC B Start preserves all world state", async () => {
    // Fake Minecraft server script that reads/writes world blocks, playerdata, DIM-1, DIM1, and session.lock
    const fakeMcScript = path.join(tmpRoot, "fake-mc-world.mjs");
    await fsp.writeFile(
      fakeMcScript,
      `
      import fs from "node:fs";
      import path from "node:path";
      import readline from "node:readline";

      const cwd = process.cwd();
      const worldDir = path.join(cwd, "world");
      fs.mkdirSync(path.join(worldDir, "region"), { recursive: true });
      fs.mkdirSync(path.join(worldDir, "DIM-1", "region"), { recursive: true });
      fs.mkdirSync(path.join(worldDir, "DIM1", "region"), { recursive: true });
      fs.mkdirSync(path.join(worldDir, "playerdata"), { recursive: true });
      fs.writeFileSync(path.join(worldDir, "session.lock"), "active-lock");

      if (!fs.existsSync(path.join(worldDir, "level.dat"))) {
        fs.writeFileSync(path.join(worldDir, "level.dat"), "initial-level");
      }

      console.log('[00:00:01] [Server thread/INFO]: Done (0.200s)! For help, type "help"');

      const rl = readline.createInterface({ input: process.stdin });
      rl.on("line", (line) => {
        const cmd = line.trim();
        if (cmd === "play-mutation") {
          fs.writeFileSync(path.join(worldDir, "region", "r.0.0.mca"), "diamond-castle-blocks");
          fs.writeFileSync(path.join(worldDir, "DIM-1", "region", "r.0.0.mca"), "nether-portal-chunk");
          fs.writeFileSync(path.join(worldDir, "DIM1", "region", "r.0.0.mca"), "end-dragon-island");
          fs.writeFileSync(
            path.join(worldDir, "playerdata", "alice-uuid.dat"),
            JSON.stringify({ pos: [120, 64, -45], inventory: ["netherite_sword", "golden_apple:16"] })
          );
          console.log("[00:00:02] [Server thread/INFO]: Saved the game");
        } else if (cmd === "stop") {
          console.log("[00:00:03] [Server thread/INFO]: Stopping server");
          process.exit(0);
        }
      });
      `,
      "utf8"
    );

    // PC A starts session
    const pcADir = path.join(tmpRoot, "pcA");
    const sessionA = new HostSessionManager({
      coordinator: infra.makeCoordinator("alice-id", "AliceMC"),
      mcVersion: "1.21.4",
      hostAddress: "alice.gl.joinmc.link",
      eulaAccepted: true,
      serverDir: path.join(pcADir, "server"),
      cacheDir: path.join(pcADir, "cache"),
      runtimesDir: path.join(pcADir, "runtimes"),
      backupsDir: path.join(pcADir, "backups"),
      tempDir: path.join(pcADir, "tmp"),
      driveUploadBaseUrl: `${baseUrl}/upload/drive/v3/files`,
      driveApiBaseUrl: `${baseUrl}/drive/v3/files`,
      spawnCommandOverride: { command: process.execPath, args: [fakeMcScript] },
    });

    const startA = await sessionA.startSession();
    expect(startA.role).toBe("host");
    expect(startA.baseVersion).toBe(0);

    // Simulate gameplay (placing blocks, visiting Nether & End, updating player inventory & position)
    sessionA.getRunner().sendCommand("play-mutation");
    await new Promise((r) => setTimeout(r, 100));

    // PC A stops -> zips, uploads, commits v1, releases lock
    const stopA = await sessionA.stopSession();
    expect(stopA.committedVersion).toBe(1);
    expect(infra.getLock()).toBeNull();

    // PC B starts session -> joins (epoch 2), pulls v1, starts server
    const pcBDir = path.join(tmpRoot, "pcB");
    const sessionB = new HostSessionManager({
      coordinator: infra.makeCoordinator("bob-id", "BobMC"),
      mcVersion: "1.21.4",
      hostAddress: "bob.gl.joinmc.link",
      eulaAccepted: true,
      serverDir: path.join(pcBDir, "server"),
      cacheDir: path.join(pcBDir, "cache"),
      runtimesDir: path.join(pcBDir, "runtimes"),
      backupsDir: path.join(pcBDir, "backups"),
      tempDir: path.join(pcBDir, "tmp"),
      driveUploadBaseUrl: `${baseUrl}/upload/drive/v3/files`,
      driveApiBaseUrl: `${baseUrl}/drive/v3/files`,
      spawnCommandOverride: { command: process.execPath, args: [fakeMcScript] },
    });

    const startB = await sessionB.startSession();
    expect(startB.role).toBe("host");
    expect(startB.baseVersion).toBe(1);
    expect(startB.lock?.epoch).toBe(2);

    // Verify PC B has all blocks, Nether, End, and player inventory/position intact
    const pcBWorld = path.join(pcBDir, "server", "world");
    expect(await fsp.readFile(path.join(pcBWorld, "region", "r.0.0.mca"), "utf8")).toBe(
      "diamond-castle-blocks"
    );
    expect(await fsp.readFile(path.join(pcBWorld, "DIM-1", "region", "r.0.0.mca"), "utf8")).toBe(
      "nether-portal-chunk"
    );
    expect(await fsp.readFile(path.join(pcBWorld, "DIM1", "region", "r.0.0.mca"), "utf8")).toBe(
      "end-dragon-island"
    );
    const playerData = JSON.parse(
      await fsp.readFile(path.join(pcBWorld, "playerdata", "alice-uuid.dat"), "utf8")
    );
    expect(playerData).toEqual({
      pos: [120, 64, -45],
      inventory: ["netherite_sword", "golden_apple:16"],
    });

    // Cleanly stop PC B
    const stopB = await sessionB.stopSession();
    expect(stopB.committedVersion).toBe(2);
    expect(fs.existsSync(path.join(pcBDir, "server", "eula.txt"))).toBe(true);
    expect(fs.existsSync(path.join(pcBDir, "server", "server.properties"))).toBe(true);
  });
});
