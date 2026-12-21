import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type {
  CommitRequest,
  DriveTokenPurpose,
  HistoryEntry,
  Lock,
  ReleaseReason,
  SessionState,
} from "@sharedcraft/shared";
import { TakeoverWatcher } from "../network/takeover.js";
import { runLiveCheckpoint } from "./checkpoint.js";
import { HeartbeatMonitor } from "./heartbeat.js";
import { isProcessAlive, LocalStateStore, reapOrphanedServer } from "./local-state.js";
import { recoverUnsyncedChanges } from "./recovery.js";
import { MinecraftServerRunner } from "./runner.js";
import { HostSessionManager, type CoordinatorClient } from "./session.js";

function createPhase5Infra() {
  const driveFiles = new Map<string, { data: Buffer; sha256: string }>();
  const uploadSessions = new Map<string, { chunks: Buffer[]; totalSize: number }>();
  let nextId = 1;

  let lock: Lock | null = null;
  let epoch = 0;
  let history: HistoryEntry[] = [];
  let sessionState: SessionState | null = null;
  let networkDown = false;

  const driveServer = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");

    if (req.method === "POST" && url.pathname === "/upload/drive/v3/files") {
      const totalSize = Number(req.headers["x-upload-content-length"] ?? "0");
      for await (const _ of req) {
        // drain
      }
      const sessId = `s-${nextId++}`;
      uploadSessions.set(sessId, { chunks: [], totalSize });
      const addr = driveServer.address() as { port: number };
      res.writeHead(200, { location: `http://127.0.0.1:${addr.port}/upload/session/${sessId}` });
      res.end();
      return;
    }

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
      const fileId = `drive-f-${nextId++}`;
      driveFiles.set(fileId, { data: full, sha256 });
      uploadSessions.delete(sessId);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: fileId, size: String(full.length), sha256Checksum: sha256 }));
      return;
    }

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

  function resetState() {
    lock = null;
    epoch = 0;
    history = [];
    sessionState = null;
    networkDown = false;
  }

  function makeCoordinator(memberId: string, name: string): CoordinatorClient {
    return {
      async status() {
        if (networkDown) throw new Error("ECONNREFUSED: simulated network cut");
        return {
          lock,
          latest: history[0] ?? null,
          sessionState,
          serverTime: new Date().toISOString(),
        };
      },
      async join(address?: string) {
        if (networkDown) throw new Error("ECONNREFUSED: simulated network cut");
        if (lock && lock.host !== memberId) {
          return { role: "guest", lock, latest: history[0] ?? null };
        }
        epoch++;
        const now = new Date().toISOString();
        lock = {
          host: memberId,
          hostName: name,
          address: address ?? "127.0.0.1:25565",
          epoch,
          acquiredAt: now,
          lastHeartbeat: now,
        };
        sessionState = { mode: "active", updatedAt: now, lastHostName: name };
        return { role: "host", lock, latest: history[0] ?? null };
      },
      async heartbeat(reqEpoch: number) {
        if (networkDown) throw new Error("ECONNREFUSED: simulated network cut");
        if (!lock || lock.host !== memberId || lock.epoch !== reqEpoch) {
          throw new Error("409 Lock lost or stale epoch");
        }
        lock.lastHeartbeat = new Date().toISOString();
        return { ok: true, epoch: reqEpoch, ttlMs: 120_000 };
      },
      async getDriveToken(purpose: DriveTokenPurpose, reqEpoch?: number) {
        if (purpose === "upload" && (!lock || lock.host !== memberId || lock.epoch !== reqEpoch)) {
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
        if (!lock || lock.host !== memberId || lock.epoch !== payload.epoch) {
          throw new Error("409 Lock lost");
        }
        const latestVer = history[0]?.version ?? 0;
        if (payload.parent !== latestVer) {
          throw new Error("409 Parent mismatch");
        }
        const entry: HistoryEntry = {
          version: latestVer + 1,
          fileId: payload.fileId,
          sha256: payload.sha256,
          size: payload.size,
          host: memberId,
          hostName: name,
          time: new Date().toISOString(),
        };
        history.unshift(entry);
        return { version: entry.version, entry };
      },
      async release(reqEpoch: number, reason: ReleaseReason = "end_session") {
        if (!lock || lock.host !== memberId || lock.epoch !== reqEpoch) {
          throw new Error("409 Lock lost");
        }
        lock = null;
        sessionState = {
          mode: reason === "handover" ? "handover" : "ended",
          updatedAt: new Date().toISOString(),
          lastHostName: name,
        };
        return { ok: true };
      },
    };
  }

  return {
    driveServer,
    resetState,
    makeCoordinator,
    setNetworkDown: (down: boolean) => {
      networkDown = down;
    },
    getHistory: () => history,
    getLock: () => lock,
    getSessionState: () => sessionState,
  };
}

describe("Phase 5 Heartbeat, Anti-Crash, Checkpoints, Recovery & Takeover", () => {
  const infra = createPhase5Infra();
  let baseUrl = "";
  let tmpRoot = "";

  beforeAll(async () => {
    await new Promise<void>((resolve) => infra.driveServer.listen(0, "127.0.0.1", resolve));
    const addr = infra.driveServer.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => infra.driveServer.close(() => resolve()));
  });

  beforeEach(async () => {
    infra.resetState();
    tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "sharedcraft-p5-"));
  });

  afterEach(async () => {
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  });

  async function writeFakeMcScript(filePath: string) {
    await fsp.writeFile(
      filePath,
      `
      import fs from "node:fs";
      import path from "node:path";
      import readline from "node:readline";

      const worldDir = path.join(process.cwd(), "world");
      fs.mkdirSync(worldDir, { recursive: true });
      fs.writeFileSync(path.join(worldDir, "session.lock"), "locked");
      if (!fs.existsSync(path.join(worldDir, "level.dat"))) {
        fs.writeFileSync(path.join(worldDir, "level.dat"), "world-data");
      }
      const cmdLog = path.join(process.cwd(), "commands.log");

      console.log('[00:00:01] [Server thread/INFO]: Done (0.100s)! For help, type "help"');

      const rl = readline.createInterface({ input: process.stdin });
      rl.on("line", (line) => {
        const cmd = line.trim();
        fs.appendFileSync(cmdLog, cmd + "\\n");
        if (cmd === "save-all flush") {
          console.log("[00:00:02] [Server thread/INFO]: Saved the game");
        } else if (cmd === "stop") {
          process.exit(0);
        }
      });
      `,
      "utf8"
    );
  }

  it("re-enables save-on during live checkpoint even when the copy step fails, and commits when copy succeeds", async () => {
    const script = path.join(tmpRoot, "mc-cp.mjs");
    const serverDir = path.join(tmpRoot, "server");
    await fsp.mkdir(serverDir, { recursive: true });
    await writeFakeMcScript(script);

    const coord = infra.makeCoordinator("alice", "AliceMC");
    await coord.join("alice.gl.joinmc.link");

    const runner = new MinecraftServerRunner();
    await runner.start({ command: process.execPath, args: [script], cwd: serverDir });

    try {
      // 1. Copy fails -> save-on MUST still be sent!
      await expect(
        runLiveCheckpoint({
          runner,
          coordinator: coord,
          epoch: 1,
          baseVersion: 0,
          serverDir,
          tempDir: path.join(tmpRoot, "tmp"),
          driveUploadBaseUrl: `${baseUrl}/upload/drive/v3/files`,
          copyDirImpl: async () => {
            throw new Error("Simulated disk full during copy");
          },
        })
      ).rejects.toThrow(/Simulated disk full/);

      await new Promise((r) => setTimeout(r, 80));
      const cmdsAfterFail = (await fsp.readFile(path.join(serverDir, "commands.log"), "utf8"))
        .trim()
        .split("\n");
      expect(cmdsAfterFail).toEqual(["save-off", "save-all flush", "save-on"]);

      // 2. Normal checkpoint succeeds -> commits v1 and re-enables save-on
      const cp = await runLiveCheckpoint({
        runner,
        coordinator: coord,
        epoch: 1,
        baseVersion: 0,
        serverDir,
        tempDir: path.join(tmpRoot, "tmp"),
        driveUploadBaseUrl: `${baseUrl}/upload/drive/v3/files`,
      });
      expect(cp.committedVersion).toBe(1);
    } finally {
      await runner.stop();
    }
  });

  it("cutting the network: stops the server after 90s without heartbeat renewal and keeps changes locally", async () => {
    const script = path.join(tmpRoot, "mc-net.mjs");
    await writeFakeMcScript(script);

    let virtualNow = 1_000_000;
    let lostReason: string | null = null;

    const coord = infra.makeCoordinator("alice", "AliceMC");
    const session = new HostSessionManager({
      coordinator: coord,
      mcVersion: "1.21.4",
      hostAddress: "alice.gl.joinmc.link",
      eulaAccepted: true,
      serverDir: path.join(tmpRoot, "server"),
      cacheDir: path.join(tmpRoot, "cache"),
      runtimesDir: path.join(tmpRoot, "runtimes"),
      backupsDir: path.join(tmpRoot, "backups"),
      tempDir: path.join(tmpRoot, "tmp"),
      checkpointIntervalSec: 0, // disable background checkpoint timer in test
      heartbeatIntervalMs: 60_000, // drive ticks manually
      heartbeatFailStopMs: 90_000,
      now: () => virtualNow,
      driveUploadBaseUrl: `${baseUrl}/upload/drive/v3/files`,
      driveApiBaseUrl: `${baseUrl}/drive/v3/files`,
      spawnCommandOverride: { command: process.execPath, args: [script] },
      onLockLost: (reason) => {
        lostReason = reason;
      },
    });

    await session.startSession();
    expect(session.getRunner().getState()).toBe("running");

    // Cut the network!
    infra.setNetworkDown(true);

    // Tick at +30s and +60s -> still running (within 90s fail-stop window)
    const monitor = session.getHeartbeatMonitor() as HeartbeatMonitor;
    virtualNow += 30_000;
    await monitor.tick();
    expect(session.getRunner().getState()).toBe("running");

    virtualNow += 30_000;
    await monitor.tick();
    expect(session.getRunner().getState()).toBe("running");

    // Tick at +90s -> fail-stop triggers BEFORE 120s lock expiry!
    virtualNow += 30_000;
    await monitor.tick();

    expect(lostReason).toBe("RENEWAL_TIMEOUT_90S");
    expect(session.getRunner().getState()).toBe("stopped");
    const state = await session.getStateStore().read();
    expect(state.unsyncedChanges).toBe(true);
    expect(fs.existsSync(path.join(tmpRoot, "server", "world", "level.dat"))).toBe(true);
  });

  it("killing the server: restarts from local files up to 3 attempts, then stops at the limit", async () => {
    const script = path.join(tmpRoot, "mc-crash.mjs");
    await writeFakeMcScript(script);

    const restartedAttempts: number[] = [];
    let crashLimitHit = 0;

    const coord = infra.makeCoordinator("alice", "AliceMC");
    const session = new HostSessionManager({
      coordinator: coord,
      mcVersion: "1.21.4",
      hostAddress: "alice.gl.joinmc.link",
      eulaAccepted: true,
      serverDir: path.join(tmpRoot, "server"),
      cacheDir: path.join(tmpRoot, "cache"),
      runtimesDir: path.join(tmpRoot, "runtimes"),
      backupsDir: path.join(tmpRoot, "backups"),
      tempDir: path.join(tmpRoot, "tmp"),
      checkpointIntervalSec: 0,
      heartbeatIntervalMs: 60_000,
      maxCrashRestarts: 3,
      driveUploadBaseUrl: `${baseUrl}/upload/drive/v3/files`,
      driveApiBaseUrl: `${baseUrl}/drive/v3/files`,
      spawnCommandOverride: { command: process.execPath, args: [script] },
      onServerRestarted: (attempt) => restartedAttempts.push(attempt),
      onCrashLimitReached: (attempts) => {
        crashLimitHit = attempts;
      },
    });

    await session.startSession();
    // Write a local unsynced file to verify restarts preserve local files
    await fsp.writeFile(path.join(tmpRoot, "server", "world", "local-build.txt"), "castle");

    // Kill the server 4 times (attempts 1, 2, 3 restart; 4th hits limit)
    for (let i = 1; i <= 4; i++) {
      const pid = session.getRunner().getPid();
      expect(pid).toBeTruthy();
      process.kill(pid!, "SIGKILL");
      // Deterministically wait for restart or crash limit callback
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const done =
          i <= 3
            ? restartedAttempts.length >= i && session.getRunner().getPid() !== null && session.getRunner().getPid() !== pid
            : crashLimitHit > 0;
        if (done) break;
        await new Promise((r) => setTimeout(r, 25));
      }
    }

    expect(restartedAttempts).toEqual([1, 2, 3]);
    expect(crashLimitHit).toBe(4);
    expect(await fsp.readFile(path.join(tmpRoot, "server", "world", "local-build.txt"), "utf8")).toBe(
      "castle"
    );
  });

  it("killing the app: finds and stops an orphaned server on relaunch", async () => {
    // Spawn an independent child process simulating an orphaned Minecraft server after app crash
    const orphan = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore",
    });
    expect(orphan.pid).toBeTruthy();
    expect(isProcessAlive(orphan.pid!)).toBe(true);

    const store = new LocalStateStore(path.join(tmpRoot, "local-state.json"));
    await store.write({
      baseVersion: 2,
      unsyncedChanges: false,
      activePid: orphan.pid!,
      activeEpoch: 5,
      serverDir: path.join(tmpRoot, "server"),
      updatedAt: new Date().toISOString(),
    });

    const reaped = await reapOrphanedServer(store, { graceMs: 1000 });
    expect(reaped.foundOrphan).toBe(true);
    expect(reaped.killedPid).toBe(orphan.pid);
    expect(isProcessAlive(orphan.pid!)).toBe(false);

    const afterState = await store.read();
    expect(afterState.activePid).toBeNull();
    expect(afterState.unsyncedChanges).toBe(true);
  });

  it("hand over & takeover race: can-host apps race to join, exactly one wins, and end_session prevents takeover", async () => {
    const script = path.join(tmpRoot, "mc-handover.mjs");
    await writeFakeMcScript(script);

    const coordA = infra.makeCoordinator("alice", "AliceMC");
    const coordB = infra.makeCoordinator("bob", "BobMC");
    const coordC = infra.makeCoordinator("charlie", "CharlieMC");

    // Host A starts and then stops with "handover"
    const sessionA = new HostSessionManager({
      coordinator: coordA,
      mcVersion: "1.21.4",
      hostAddress: "alice.gl.joinmc.link",
      eulaAccepted: true,
      serverDir: path.join(tmpRoot, "a", "server"),
      cacheDir: path.join(tmpRoot, "a", "cache"),
      runtimesDir: path.join(tmpRoot, "a", "runtimes"),
      backupsDir: path.join(tmpRoot, "a", "backups"),
      tempDir: path.join(tmpRoot, "a", "tmp"),
      checkpointIntervalSec: 0,
      heartbeatIntervalMs: 60_000,
      driveUploadBaseUrl: `${baseUrl}/upload/drive/v3/files`,
      driveApiBaseUrl: `${baseUrl}/drive/v3/files`,
      spawnCommandOverride: { command: process.execPath, args: [script] },
    });

    await sessionA.startSession();
    const stopRes = await sessionA.stopSession("handover");
    expect(stopRes.reason).toBe("handover");
    expect(infra.getSessionState()?.mode).toBe("handover");

    // Both Bob and Charlie poll and race to take over -> exactly ONE wins!
    const winners: string[] = [];
    const watcherB = new TakeoverWatcher({
      canHost: true,
      getStatus: () => coordB.status!(),
      onAttemptTakeover: async () => {
        const res = await coordB.join("bob.gl.joinmc.link");
        if (res.role === "host") {
          winners.push("BobMC");
          return "won";
        }
        return "lost";
      },
    });
    const watcherC = new TakeoverWatcher({
      canHost: true,
      getStatus: () => coordC.status!(),
      onAttemptTakeover: async () => {
        const res = await coordC.join("charlie.gl.joinmc.link");
        if (res.role === "host") {
          winners.push("CharlieMC");
          return "won";
        }
        return "lost";
      },
    });

    await Promise.all([watcherB.pollOnce(), watcherC.pollOnce()]);
    expect(winners.length).toBe(1);
    expect(infra.getLock()?.epoch).toBe(2);

    // Now release with "end_session" -> TakeoverWatcher must NOT attempt takeover!
    const winnerCoord = winners[0] === "BobMC" ? coordB : coordC;
    await winnerCoord.release(2, "end_session");
    expect(infra.getSessionState()?.mode).toBe("ended");

    let endedTriggered = false;
    let unexpectedTakeover = false;
    const watcherAfterEnd = new TakeoverWatcher({
      canHost: true,
      getStatus: () => coordA.status!(),
      onSessionEnded: () => {
        endedTriggered = true;
      },
      onAttemptTakeover: async () => {
        unexpectedTakeover = true;
        return "lost";
      },
    });
    await watcherAfterEnd.pollOnce();
    expect(endedTriggered).toBe(true);
    expect(unexpectedTakeover).toBe(false);
  });

  it("old host returning late backs up unsynced changes instead of overwriting newer Drive world; uploads only when parent is still latest", async () => {
    const coordA = infra.makeCoordinator("alice", "AliceMC");
    const coordB = infra.makeCoordinator("bob", "BobMC");

    // Setup Alice's local server with unsynced changes based on v0
    const aliceServerDir = path.join(tmpRoot, "alice", "server");
    const aliceBackupsDir = path.join(tmpRoot, "alice", "backups");
    await fsp.mkdir(path.join(aliceServerDir, "world"), { recursive: true });
    await fsp.writeFile(path.join(aliceServerDir, "world", "level.dat"), "alice-offline-work");

    const aliceStore = new LocalStateStore(path.join(tmpRoot, "alice", "local-state.json"));
    await aliceStore.write({
      baseVersion: 0,
      unsyncedChanges: true,
      activePid: null,
      activeEpoch: null,
      serverDir: aliceServerDir,
      updatedAt: new Date().toISOString(),
    });

    // Meanwhile Bob takes over and commits v1!
    await coordB.join("bob.gl.joinmc.link");
    await coordB.commit({
      epoch: 1,
      parent: 0,
      fileId: "bob-v1-file",
      sha256: "b".repeat(64),
      size: 512,
    });
    await coordB.release(1, "handover");

    // Alice returns late and acquires epoch 2 -> remoteLatestVersion is 1 != Alice's baseVersion (0)
    await coordA.join("alice.gl.joinmc.link");
    const lateOutcome = await recoverUnsyncedChanges({
      stateStore: aliceStore,
      coordinator: coordA,
      epoch: 2,
      remoteLatestVersion: 1,
      serverDir: aliceServerDir,
      backupsDir: aliceBackupsDir,
      tempDir: path.join(tmpRoot, "alice", "tmp"),
      driveUploadBaseUrl: `${baseUrl}/upload/drive/v3/files`,
    });

    expect(lateOutcome.action).toBe("backed_up_conflict");
    if (lateOutcome.action === "backed_up_conflict") {
      expect(
        await fsp.readFile(path.join(lateOutcome.backupPath, "world", "level.dat"), "utf8")
      ).toBe("alice-offline-work");
    }
    // Latest version on coordinator is STILL Bob's v1 (never overwritten!)
    expect(infra.getHistory()[0]?.fileId).toBe("bob-v1-file");

    // Now test when parent IS still latest (baseVersion === 1 === remoteLatestVersion) -> uploads as v2!
    await aliceStore.patch({ baseVersion: 1, unsyncedChanges: true });
    const cleanOutcome = await recoverUnsyncedChanges({
      stateStore: aliceStore,
      coordinator: coordA,
      epoch: 2,
      remoteLatestVersion: 1,
      serverDir: aliceServerDir,
      backupsDir: aliceBackupsDir,
      tempDir: path.join(tmpRoot, "alice", "tmp"),
      driveUploadBaseUrl: `${baseUrl}/upload/drive/v3/files`,
    });

    expect(cleanOutcome.action).toBe("uploaded");
    if (cleanOutcome.action === "uploaded") {
      expect(cleanOutcome.committedVersion).toBe(2);
    }
    expect((await aliceStore.read()).unsyncedChanges).toBe(false);
  });
});
