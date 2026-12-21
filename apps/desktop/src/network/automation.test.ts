import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LocalStateStore } from "../server/local-state.js";
import { GuestWorldMirrorSyncer } from "../storage/mirror-sync.js";
import { zipWorldBundle } from "../storage/world-bundle.js";
import { PlayitProcessManager, parsePlayitOutputLine } from "./playit-runner.js";

const tmpDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "sharedcraft-auto-test-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

describe("Managed playit.gg Runner & Guest Background Mirror Sync", () => {
  it("starts a managed playit process, auto-detects tunnel address & claim URL, and stops cleanly", async () => {
    expect(parsePlayitOutputLine("tunnel ready at cool-world.gl.joinmc.link")).toEqual({
      address: "cool-world.gl.joinmc.link",
    });
    expect(parsePlayitOutputLine("Visit https://playit.gg/claim/abc123XYZ to link")).toEqual({
      claimUrl: "https://playit.gg/claim/abc123XYZ",
    });

    let detectedAddr: string | null = null;
    let detectedClaim: string | null = null;

    const manager = new PlayitProcessManager({
      binaryPathOverride: process.execPath,
      argsOverride: [
        "-e",
        [
          "console.log('Visit https://playit.gg/claim/testClaim99 to claim');",
          "console.log('Assigned tunnel: friends-smp.gl.joinmc.link');",
          "setInterval(() => {}, 5000);",
        ].join(" "),
      ],
      onAddressDetected: (a) => {
        detectedAddr = a;
      },
      onClaimUrlDetected: (u) => {
        detectedClaim = u;
      },
    });

    const started = await manager.start();
    expect(started.running).toBe(true);
    expect(started.pid).toBeTruthy();

    const deadline = Date.now() + 4000;
    while (Date.now() < deadline && (!detectedAddr || !detectedClaim)) {
      await new Promise((r) => setTimeout(r, 25));
    }

    expect(detectedAddr).toBe("friends-smp.gl.joinmc.link");
    expect(detectedClaim).toBe("https://playit.gg/claim/testClaim99");
    expect(manager.getStatus().detectedAddress).toBe("friends-smp.gl.joinmc.link");

    await manager.stop();
    expect(manager.getStatus().running).toBe(false);
  });

  it("syncs hosted world checkpoints to a guest PC's local files in the background, backs up old copy, and never mutates while hosting", async () => {
    const root = await makeTempDir();
    const hostServerDir = path.join(root, "host-server");
    const guestServerDir = path.join(root, "guest-server");
    const backupsDir = path.join(root, "backups");
    const tempDir = path.join(root, "tmp");
    const stateStore = new LocalStateStore(path.join(root, "guest-state.json"));

    // Guest starts with local v1
    await fsp.mkdir(path.join(guestServerDir, "world", "region"), { recursive: true });
    await fsp.writeFile(path.join(guestServerDir, "world", "level.dat"), "v1-data");
    await stateStore.write({
      baseVersion: 1,
      unsyncedChanges: false,
      activePid: null,
      activeEpoch: null,
      serverDir: guestServerDir,
      updatedAt: new Date().toISOString(),
    });

    // Host publishes checkpoint v2
    await fsp.mkdir(path.join(hostServerDir, "world", "region"), { recursive: true });
    await fsp.writeFile(path.join(hostServerDir, "world", "level.dat"), "v2-hosted-checkpoint");
    const v2Zip = path.join(root, "v2.zip");
    const v2Bundle = await zipWorldBundle(hostServerDir, v2Zip, "world");
    const v2Bytes = await fsp.readFile(v2Bundle.zipPath);

    const mockFetch: typeof fetch = async () =>
      new Response(new Uint8Array(v2Bytes), {
        status: 200,
        headers: { "content-length": String(v2Bytes.length) },
      });

    let hostingFlag = true;
    const coordinator = {
      async status() {
        return {
          lock: {
            host: "host-1",
            hostName: "Alice",
            address: "alice.gl.joinmc.link",
            epoch: 1,
            startedAt: new Date().toISOString(),
            lastHeartbeat: new Date().toISOString(),
          },
          latest: {
            version: 2,
            fileId: "worlds/v2.zip",
            sha256: v2Bundle.sha256,
            size: v2Bundle.size,
            host: "host-1",
            hostName: "Alice",
            time: new Date().toISOString(),
          },
          sessionState: null,
          serverTime: new Date().toISOString(),
        };
      },
      async join() {
        throw new Error("unused");
      },
      async getDriveToken() {
        throw new Error("unused");
      },
      async requestStorageTransfer() {
        return {
          provider: "r2" as const,
          purpose: "download" as const,
          method: "GET" as const,
          presignedUrl: "https://r2.test/worlds/v2.zip",
          fileId: "worlds/v2.zip",
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        };
      },
      async commit() {
        throw new Error("unused");
      },
      async release() {
        throw new Error("unused");
      },
    };

    const syncer = new GuestWorldMirrorSyncer({
      coordinator,
      stateStore,
      serverDir: guestServerDir,
      backupsDir,
      tempDir,
      isHosting: () => hostingFlag,
      fetchImpl: mockFetch,
    });

    // 1. Must refuse to sync while hosting
    const blocked = await syncer.syncOnce();
    expect(blocked.synced).toBe(false);
    expect(blocked.reason).toBe("currently_hosting");

    // 2. As guest, syncs v2 cleanly and backs up v1
    hostingFlag = false;
    const synced = await syncer.syncOnce();
    expect(synced.synced).toBe(true);
    expect(synced.version).toBe(2);
    expect(synced.backupPath).toBeTruthy();
    expect(await fsp.readFile(path.join(guestServerDir, "world", "level.dat"), "utf8")).toBe(
      "v2-hosted-checkpoint"
    );
    expect((await stateStore.read()).baseVersion).toBe(2);

    // 3. Running again when already at v2 is a no-op
    const noop = await syncer.syncOnce();
    expect(noop.synced).toBe(false);
    expect(noop.reason).toBe("already_up_to_date");
  });
});
