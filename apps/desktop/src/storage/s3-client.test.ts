import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  downloadWorldArchive,
  presignedDownload,
  presignedUpload,
  uploadWorldArchive,
} from "./s3-client.js";
import { installWorldBundleFromZip, zipWorldBundle } from "./world-bundle.js";
import { computeFileSha256 } from "./zip.js";

const tmpDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "sharedcraft-s3-test-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

describe("Desktop S3/R2 Presigned Transfer & Dual World Folder Layouts", () => {
  it("retries transient 503 during presigned upload and resumes interrupted 206 presigned download", async () => {
    const root = await makeTempDir();
    const srcFile = path.join(root, "world.zip");
    const payload = crypto.randomBytes(64 * 1024);
    await fsp.writeFile(srcFile, payload);
    const { sha256, size } = await computeFileSha256(srcFile);

    let putAttempts = 0;
    let storedBytes: Buffer | null = null;
    let getAttempts = 0;

    const mockFetch: typeof fetch = async (_input, init) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "PUT") {
        putAttempts++;
        if (putAttempts === 1) {
          return new Response("Temporary R2 hiccup", { status: 503 });
        }
        storedBytes = Buffer.from(init?.body as Buffer);
        return new Response(null, { status: 200 });
      }
      if (method === "GET") {
        getAttempts++;
        const headers = new Headers(init?.headers);
        const range = headers.get("range");
        if (getAttempts === 1) {
          // Simulate an interrupted transfer returning only the first half
          const half = storedBytes!.subarray(0, 32 * 1024);
          return new Response(new Uint8Array(half), {
            status: 200,
            headers: { "content-length": String(half.length) },
          });
        }
        expect(range).toBe(`bytes=${32 * 1024}-`);
        const rest = storedBytes!.subarray(32 * 1024);
        return new Response(new Uint8Array(rest), {
          status: 206,
          headers: { "content-length": String(rest.length) },
        });
      }
      return new Response(null, { status: 405 });
    };

    const up = await presignedUpload({
      zipPath: srcFile,
      presignedUrl: "https://acct.r2.cloudflarestorage.com/bucket/worlds/v1.zip?sig=abc",
      fileId: "worlds/v1.zip",
      retryBaseDelayMs: 5,
      fetchImpl: mockFetch,
    });
    expect(putAttempts).toBe(2);
    expect(up.sha256).toBe(sha256);
    expect(up.size).toBe(size);

    const destFile = path.join(root, "downloaded.zip");
    const dl = await presignedDownload({
      presignedUrl: "https://acct.r2.cloudflarestorage.com/bucket/worlds/v1.zip?sig=def",
      destPath: destFile,
      expectedSha256: sha256,
      expectedSize: size,
      retryBaseDelayMs: 5,
      fetchImpl: mockFetch,
    });
    expect(getAttempts).toBe(2);
    expect(dl.sha256).toBe(sha256);
    expect(Buffer.compare(await fsp.readFile(destFile), payload)).toBe(0);
  });

  it("round-trips BOTH classic (<=1.21.x) and modern (26.x) world folder layouts through R2/S3 transfer", async () => {
    const root = await makeTempDir();
    const bucket = new Map<string, Buffer>();

    const mockFetch: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input.toString());
      const key = url.pathname.slice(1);
      if (init?.method === "PUT") {
        bucket.set(key, Buffer.from(init.body as Buffer));
        return new Response(null, { status: 200 });
      }
      const data = bucket.get(key);
      if (!data) return new Response("Not found", { status: 404 });
      return new Response(new Uint8Array(data), {
        status: 200,
        headers: { "content-length": String(data.length) },
      });
    };

    const coordinator = {
      async getDriveToken() {
        throw new Error("Should use requestStorageTransfer for R2");
      },
      async requestStorageTransfer(req: { purpose: "upload" | "download"; fileId?: string; fileName?: string }) {
        if (req.purpose === "upload") {
          const key = `worlds/${req.fileName ?? "world.zip"}`;
          return {
            provider: "r2" as const,
            purpose: "upload" as const,
            method: "PUT" as const,
            presignedUrl: `https://r2.test/${key}`,
            fileId: key,
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          };
        }
        return {
          provider: "r2" as const,
          purpose: "download" as const,
          method: "GET" as const,
          presignedUrl: `https://r2.test/${req.fileId}`,
          fileId: req.fileId!,
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        };
      },
    };

    // --- Test A: Classic <=1.21.x world layout ---
    const classicSrc = path.join(root, "classic-pc-a");
    await fsp.mkdir(path.join(classicSrc, "world", "region"), { recursive: true });
    await fsp.mkdir(path.join(classicSrc, "world", "DIM-1", "region"), { recursive: true });
    await fsp.mkdir(path.join(classicSrc, "world", "DIM1", "region"), { recursive: true });
    await fsp.mkdir(path.join(classicSrc, "world", "playerdata"), { recursive: true });
    await fsp.writeFile(path.join(classicSrc, "world", "level.dat"), "classic-level");
    await fsp.writeFile(path.join(classicSrc, "world", "session.lock"), "should-exclude");
    await fsp.writeFile(path.join(classicSrc, "world", "region", "r.0.0.mca"), "overworld-chunk");
    await fsp.writeFile(path.join(classicSrc, "world", "DIM-1", "region", "r.0.0.mca"), "nether-chunk");
    await fsp.writeFile(path.join(classicSrc, "world", "playerdata", "alice.dat"), "alice-inv");

    const classicZip = path.join(root, "classic.zip");
    const classicBundle = await zipWorldBundle(classicSrc, classicZip, "world");
    const classicUp = await uploadWorldArchive({
      coordinator,
      epoch: 1,
      zipPath: classicBundle.zipPath,
      fileName: "classic.zip",
      sha256: classicBundle.sha256,
      fetchImpl: mockFetch,
    });

    const classicDlZip = path.join(root, "classic-dl.zip");
    await downloadWorldArchive({
      coordinator,
      fileId: classicUp.fileId,
      destPath: classicDlZip,
      expectedSha256: classicUp.sha256,
      expectedSize: classicUp.size,
      fetchImpl: mockFetch,
    });

    const classicDest = path.join(root, "classic-pc-b");
    await installWorldBundleFromZip({
      zipPath: classicDlZip,
      expectedSha256: classicUp.sha256,
      serverDir: classicDest,
      backupsDir: path.join(root, "backups"),
    });
    expect(await fsp.readFile(path.join(classicDest, "world", "region", "r.0.0.mca"), "utf8")).toBe("overworld-chunk");
    expect(await fsp.readFile(path.join(classicDest, "world", "DIM-1", "region", "r.0.0.mca"), "utf8")).toBe("nether-chunk");
    expect(await fsp.readFile(path.join(classicDest, "world", "playerdata", "alice.dat"), "utf8")).toBe("alice-inv");
    expect(fs.existsSync(path.join(classicDest, "world", "session.lock"))).toBe(false);

    // --- Test B: Modern 26.x world layout ---
    const modernSrc = path.join(root, "modern-pc-a");
    await fsp.mkdir(path.join(modernSrc, "world", "dimensions", "minecraft", "overworld", "region"), { recursive: true });
    await fsp.mkdir(path.join(modernSrc, "world", "dimensions", "minecraft", "the_nether", "data"), { recursive: true });
    await fsp.mkdir(path.join(modernSrc, "world", "dimensions", "minecraft", "the_end", "data"), { recursive: true });
    await fsp.mkdir(path.join(modernSrc, "world", "players", "data"), { recursive: true });
    await fsp.mkdir(path.join(modernSrc, "world", "players", "advancements"), { recursive: true });
    await fsp.mkdir(path.join(modernSrc, "world", "players", "stats"), { recursive: true });
    await fsp.writeFile(path.join(modernSrc, "world", "level.dat"), "modern-26-level");
    await fsp.writeFile(path.join(modernSrc, "world", "session.lock"), "should-exclude");
    await fsp.writeFile(
      path.join(modernSrc, "world", "dimensions", "minecraft", "overworld", "region", "r.0.0.mca"),
      "modern-overworld-chunk"
    );
    await fsp.writeFile(
      path.join(modernSrc, "world", "dimensions", "minecraft", "the_nether", "data", "raids.dat"),
      "modern-nether"
    );
    await fsp.writeFile(path.join(modernSrc, "world", "players", "data", "alice.dat"), "modern-alice-inv");

    const modernZip = path.join(root, "modern.zip");
    const modernBundle = await zipWorldBundle(modernSrc, modernZip, "world");
    const modernUp = await uploadWorldArchive({
      coordinator,
      epoch: 2,
      zipPath: modernBundle.zipPath,
      fileName: "modern.zip",
      sha256: modernBundle.sha256,
      fetchImpl: mockFetch,
    });

    const modernDlZip = path.join(root, "modern-dl.zip");
    await downloadWorldArchive({
      coordinator,
      fileId: modernUp.fileId,
      destPath: modernDlZip,
      expectedSha256: modernUp.sha256,
      expectedSize: modernUp.size,
      fetchImpl: mockFetch,
    });

    const modernDest = path.join(root, "modern-pc-b");
    await installWorldBundleFromZip({
      zipPath: modernDlZip,
      expectedSha256: modernUp.sha256,
      serverDir: modernDest,
      backupsDir: path.join(root, "backups"),
    });
    expect(
      await fsp.readFile(
        path.join(modernDest, "world", "dimensions", "minecraft", "overworld", "region", "r.0.0.mca"),
        "utf8"
      )
    ).toBe("modern-overworld-chunk");
    expect(
      await fsp.readFile(
        path.join(modernDest, "world", "dimensions", "minecraft", "the_nether", "data", "raids.dat"),
        "utf8"
      )
    ).toBe("modern-nether");
    expect(
      await fsp.readFile(path.join(modernDest, "world", "players", "data", "alice.dat"), "utf8")
    ).toBe("modern-alice-inv");
    expect(fs.existsSync(path.join(modernDest, "world", "session.lock"))).toBe(false);
    expect((await computeFileSha256(modernDlZip)).sha256).toBe(modernUp.sha256);
  });
});
