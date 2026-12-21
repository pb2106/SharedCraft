import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { TAG_COMPOUND, TAG_STRING, writeGzippedNbt, type NbtCompound } from "../storage/nbt.js";
import { installWorldBundleFromZip, zipWorldBundle } from "../storage/world-bundle.js";
import {
  FabricServerAdapter,
  ForgeServerAdapter,
  PaperServerAdapter,
  SHAREDCRAFT_USER_AGENT,
} from "./loaders.js";
import { syncModsAndPlugins } from "./mods-sync.js";
import { redactSecrets, SessionLogger } from "./session-logger.js";
import { compareMcVersions, guardWorldVersionTransition } from "./version-guard.js";

describe("Phase 7 Loaders, Mod Sync, Version Guard, Log Redaction & Cross-OS World Transfer", () => {
  let mockServer: http.Server;
  let baseUrl = "";
  let tmpRoot = "";
  let sawPaperUserAgent = "";

  const fakeFabricJar = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from("fabric-jar")]);
  const fakePaperJar = Buffer.from("fake-paper-1.21.4-jar-bytes");
  const fakePaperSha256 = crypto.createHash("sha256").update(fakePaperJar).digest("hex");
  const fakeForgeInstaller = Buffer.from("fake-forge-installer-bytes");
  const fakeForgeSha1 = crypto.createHash("sha1").update(fakeForgeInstaller).digest("hex");
  const fakeModJar = Buffer.from("sodium-mod-binary-content");
  const fakeModSha256 = crypto.createHash("sha256").update(fakeModJar).digest("hex");

  beforeAll(async () => {
    mockServer = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");

      // Fabric Meta v2
      if (url.pathname === "/fabric/versions/loader/1.21.4") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify([{ loader: { version: "0.16.10", stable: true } }]));
        return;
      }
      if (url.pathname === "/fabric/versions/installer") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify([{ version: "1.0.1", stable: true }]));
        return;
      }
      if (url.pathname === "/fabric/versions/loader/1.21.4/0.16.10/1.0.1/server/jar") {
        res.writeHead(200, { "content-type": "application/java-archive" });
        res.end(fakeFabricJar);
        return;
      }

      // PaperMC Fill v3
      if (url.pathname === "/paper/projects/paper/versions/1.21.4/builds") {
        sawPaperUserAgent = String(req.headers["user-agent"] ?? "");
        const port = (mockServer.address() as { port: number }).port;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify([
            {
              build: 232,
              channel: "STABLE",
              downloads: {
                "server:default": {
                  name: "paper-1.21.4-232.jar",
                  url: `http://127.0.0.1:${port}/paper/download/paper-1.21.4-232.jar`,
                  size: fakePaperJar.length,
                  checksums: { sha256: fakePaperSha256 },
                },
              },
            },
          ])
        );
        return;
      }
      if (url.pathname === "/paper/download/paper-1.21.4-232.jar") {
        res.writeHead(200, { "content-type": "application/java-archive" });
        res.end(fakePaperJar);
        return;
      }

      // Forge promotions_slim.json + Maven installer + .sha1
      if (url.pathname === "/forge/promotions_slim.json") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ promos: { "1.21.4-recommended": "54.0.12" } }));
        return;
      }
      if (url.pathname === "/forge/maven/1.21.4-54.0.12/forge-1.21.4-54.0.12-installer.jar.sha1") {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end(fakeForgeSha1);
        return;
      }
      if (url.pathname === "/forge/maven/1.21.4-54.0.12/forge-1.21.4-54.0.12-installer.jar") {
        res.writeHead(200, { "content-type": "application/java-archive" });
        res.end(fakeForgeInstaller);
        return;
      }

      // Mod download
      if (url.pathname === "/mods/sodium.jar") {
        res.writeHead(200, { "content-type": "application/java-archive" });
        res.end(fakeModJar);
        return;
      }

      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => mockServer.listen(0, "127.0.0.1", resolve));
    const port = (mockServer.address() as { port: number }).port;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => mockServer.close(() => resolve()));
  });

  beforeEach(async () => {
    sawPaperUserAgent = "";
    tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "sharedcraft p7 with spaces-"));
  });

  afterEach(async () => {
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  });

  it("prepares Fabric, Paper (Fill v3 + custom User-Agent + SHA-256), and Forge (promotions_slim + SHA-1) servers", async () => {
    // 1. Fabric
    const fabric = new FabricServerAdapter(`${baseUrl}/fabric`);
    const prepFabric = await fabric.prepareServer({
      serverDir: path.join(tmpRoot, "fabric server"),
      cacheDir: path.join(tmpRoot, "cache"),
      mcVersion: "1.21.4",
    });
    expect(prepFabric.launchArgs).toEqual(["-jar", "fabric-server-launch.jar", "nogui"]);
    expect(fs.existsSync(prepFabric.jarPath)).toBe(true);

    // 2. Paper (Fill v3)
    const paper = new PaperServerAdapter(`${baseUrl}/paper`);
    const prepPaper = await paper.prepareServer({
      serverDir: path.join(tmpRoot, "paper server"),
      cacheDir: path.join(tmpRoot, "cache"),
      mcVersion: "1.21.4",
    });
    expect(sawPaperUserAgent).toBe(SHAREDCRAFT_USER_AGENT);
    expect(prepPaper.launchArgs).toEqual(["-jar", "paper-server.jar", "nogui"]);
    expect(paper.getWorldFolderNames("world")).toEqual(["world", "world_nether", "world_the_end"]);

    // 3. Forge (with spaces in serverDir!)
    let ranForgeInstaller = false;
    const forge = new ForgeServerAdapter({
      promotionsUrl: `${baseUrl}/forge/promotions_slim.json`,
      mavenBaseUrl: `${baseUrl}/forge/maven`,
      platform: "linux",
      installRunner: async (_javaBin, _installerJar, serverDir) => {
        ranForgeInstaller = true;
        const argsDir = path.join(serverDir, "libraries", "net", "minecraftforge", "forge", "1.21.4-54.0.12");
        await fsp.mkdir(argsDir, { recursive: true });
        await fsp.writeFile(path.join(argsDir, "unix_args.txt"), "-Dforge=true");
      },
    });
    const prepForge = await forge.prepareServer({
      serverDir: path.join(tmpRoot, "forge server dir"),
      cacheDir: path.join(tmpRoot, "cache"),
      mcVersion: "1.21.4",
    });
    expect(ranForgeInstaller).toBe(true);
    expect(prepForge.launchArgs).toEqual([
      "@libraries/net/minecraftforge/forge/1.21.4-54.0.12/unix_args.txt",
      "nogui",
    ]);
  });

  it("syncs mods/plugins with SHA-256 verification and removes stale jars", async () => {
    const serverDir = path.join(tmpRoot, "modded server");
    await fsp.mkdir(path.join(serverDir, "mods"), { recursive: true });
    await fsp.writeFile(path.join(serverDir, "mods", "old-removed-mod.jar"), "stale");

    const res = await syncModsAndPlugins({
      serverDir,
      serverType: "fabric",
      cacheDir: path.join(tmpRoot, "cache"),
      mods: [
        {
          name: "Sodium",
          filename: "sodium.jar",
          sha256: fakeModSha256,
          url: `${baseUrl}/mods/sodium.jar`,
        },
      ],
    });
    expect(res.synced).toEqual(["sodium.jar"]);
    expect(res.removed).toEqual(["old-removed-mod.jar"]);
    expect(fs.existsSync(path.join(serverDir, "mods", "old-removed-mod.jar"))).toBe(false);

    // Tampered hash must be rejected
    await expect(
      syncModsAndPlugins({
        serverDir,
        serverType: "fabric",
        cacheDir: path.join(tmpRoot, "cache"),
        mods: [
          {
            name: "BadMod",
            filename: "bad.jar",
            sha256: "0".repeat(64),
            url: `${baseUrl}/mods/sodium.jar`,
          },
        ],
      })
    ).rejects.toThrow(/Hash mismatch/);
  });

  it("blocks accidental world downgrades and backs up before a version upgrade", async () => {
    expect(compareMcVersions("1.21.4", "1.20.6")).toBe(1);
    expect(compareMcVersions("1.20.4", "1.21.4")).toBe(-1);

    const serverDir = path.join(tmpRoot, "ver server");
    const worldDir = path.join(serverDir, "world");
    await fsp.mkdir(worldDir, { recursive: true });

    const levelNbt: NbtCompound = {
      Data: {
        type: TAG_COMPOUND,
        value: {
          Version: {
            type: TAG_COMPOUND,
            value: { Name: { type: TAG_STRING, value: "1.21.1" } },
          },
        },
      },
    };
    await fsp.writeFile(path.join(worldDir, "level.dat"), writeGzippedNbt("", levelNbt));

    // Downgrade 1.21.1 -> 1.20.4 MUST be blocked!
    await expect(
      guardWorldVersionTransition({
        serverDir,
        targetMcVersion: "1.20.4",
        backupsDir: path.join(tmpRoot, "backups"),
      })
    ).rejects.toThrow(/WORLD_DOWNGRADE_BLOCKED/);

    // Upgrade 1.21.1 -> 1.21.4 MUST succeed AND create a pre-upgrade backup first!
    const upgraded = await guardWorldVersionTransition({
      serverDir,
      targetMcVersion: "1.21.4",
      backupsDir: path.join(tmpRoot, "backups"),
    });
    expect(upgraded.action).toBe("upgraded_with_backup");
    expect(upgraded.backupPath).toBeTruthy();
    expect(fs.existsSync(path.join(upgraded.backupPath!, "world", "level.dat"))).toBe(true);
  });

  it("redacts all tokens and secrets in per-session logs and exported logs", async () => {
    const dirty =
      "Authorization: Bearer sc_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789 " +
      "ticket=tkt_1234567890abcdef token=ya29.a0AfH6SMB_secret refresh=1//0g_secret_refresh";
    const clean = redactSecrets(dirty);
    expect(clean).not.toContain("sc_AbCdEfGh");
    expect(clean).not.toContain("tkt_123456");
    expect(clean).not.toContain("ya29.");
    expect(clean).not.toContain("1//0g_");

    const logger = new SessionLogger(path.join(tmpRoot, "logs"), "test");
    await logger.log(dirty);
    const exported = path.join(tmpRoot, "export dir", "exported.log");
    await logger.exportTo(exported);
    const content = await fsp.readFile(exported, "utf8");
    expect(content).not.toContain("sc_AbCdEfGh");
    expect(content).not.toContain("ya29.");
    expect(content).toContain("[REDACTED");
  });

  it("cross-OS acceptance: moves a world Windows -> Linux -> macOS -> Windows (with spaces & case-sensitive paths) with zero data loss", async () => {
    const winA = path.join(tmpRoot, "1 Windows Host PC", "server");
    const linuxB = path.join(tmpRoot, "2 Linux Host PC", "server");
    const macC = path.join(tmpRoot, "3 macOS Host PC", "server");
    const winD = path.join(tmpRoot, "4 Windows Return PC", "server");

    // Seed rich multi-dimension world on Windows Host A
    const seedFiles: Record<string, Buffer> = {
      "world/level.dat": crypto.randomBytes(4096),
      "world/region/r.0.0.mca": crypto.randomBytes(16384),
      "world/DIM-1/region/r.-1.0.mca": crypto.randomBytes(8192),
      "world/DIM1/region/r.0.1.mca": crypto.randomBytes(8192),
      "world/playerdata/OwnerSteve.dat": Buffer.from("inventory-bytes-exact"),
      "world/data/Raiders.dat": Buffer.from("case-sensitive-file"),
    };
    for (const [rel, buf] of Object.entries(seedFiles)) {
      const full = path.join(winA, ...rel.split("/"));
      await fsp.mkdir(path.dirname(full), { recursive: true });
      await fsp.writeFile(full, buf);
    }

    // Hop 1: Windows A -> Linux B
    const z1 = await zipWorldBundle(winA, path.join(tmpRoot, "hop1.zip"), "world");
    await installWorldBundleFromZip({
      zipPath: z1.zipPath,
      expectedSha256: z1.sha256,
      serverDir: linuxB,
      backupsDir: path.join(tmpRoot, "b1"),
      tempRootDir: tmpRoot,
    });

    // Hop 2: Linux B -> macOS C
    const z2 = await zipWorldBundle(linuxB, path.join(tmpRoot, "hop2.zip"), "world");
    await installWorldBundleFromZip({
      zipPath: z2.zipPath,
      expectedSha256: z2.sha256,
      serverDir: macC,
      backupsDir: path.join(tmpRoot, "b2"),
      tempRootDir: tmpRoot,
    });

    // Hop 3: macOS C -> Windows D
    const z3 = await zipWorldBundle(macC, path.join(tmpRoot, "hop3.zip"), "world");
    await installWorldBundleFromZip({
      zipPath: z3.zipPath,
      expectedSha256: z3.sha256,
      serverDir: winD,
      backupsDir: path.join(tmpRoot, "b3"),
      tempRootDir: tmpRoot,
    });

    // Verify every single file & byte on Windows D matches Windows A identically!
    for (const [rel, expectedBuf] of Object.entries(seedFiles)) {
      const actualBuf = await fsp.readFile(path.join(winD, ...rel.split("/")));
      expect(actualBuf.equals(expectedBuf)).toBe(true);
    }
  });
});
