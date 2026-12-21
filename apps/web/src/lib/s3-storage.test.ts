import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import { APP_VERSION_HEADER, LOCK_TTL_MS, MIN_APP_VERSION } from "@sharedcraft/shared";
import {
  handleCommit,
  handleJoin,
  handleStorageTransfer,
  type CoordinatorDeps,
} from "./coordinator";
import { createMember } from "./members";
import { createMemoryRateLimiter } from "./ratelimit";
import { createMemoryRedisAdapter } from "./test-redis";
import {
  createPresignedS3Url,
  createS3ObjectStore,
  type S3StorageConfig,
} from "./s3-storage";

function makeReq(path: string, token: string, body?: unknown): Request {
  return new Request(`http://localhost:3000${path}`, {
    method: body !== undefined ? "POST" : "GET",
    headers: {
      authorization: `Bearer ${token}`,
      [APP_VERSION_HEADER]: MIN_APP_VERSION,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

describe("Cloudflare R2 & S3-Compatible Storage", () => {
  const r2Config: S3StorageConfig = {
    provider: "r2",
    endpoint: "https://acct123.r2.cloudflarestorage.com",
    region: "auto",
    bucket: "sharedcraft-worlds",
    accessKeyId: "AKIAEXAMPLE123",
    secretAccessKey: "secret-key-example-456",
  };

  it("generates valid AWS SigV4 presigned PUT and GET URLs for Cloudflare R2 and S3", () => {
    const fixedDate = new Date("2026-05-01T12:00:00.000Z");
    const putUrl = createPresignedS3Url({
      config: r2Config,
      method: "PUT",
      objectKey: "worlds/v1.zip",
      expiresInSec: 900,
      now: fixedDate,
    });
    const parsed = new URL(putUrl);
    expect(parsed.origin).toBe("https://acct123.r2.cloudflarestorage.com");
    expect(parsed.pathname).toBe("/sharedcraft-worlds/worlds/v1.zip");
    expect(parsed.searchParams.get("X-Amz-Algorithm")).toBe("AWS4-HMAC-SHA256");
    expect(parsed.searchParams.get("X-Amz-Credential")).toBe("AKIAEXAMPLE123/20260501/auto/s3/aws4_request");
    expect(parsed.searchParams.get("X-Amz-Expires")).toBe("900");
    expect(parsed.searchParams.get("X-Amz-Signature")).toMatch(/^[a-f0-9]{64}$/);

    const b2Config: S3StorageConfig = {
      provider: "s3",
      endpoint: "https://s3.us-west-004.backblazeb2.com",
      region: "us-west-004",
      bucket: "my-mc-world",
      accessKeyId: "B2KEY",
      secretAccessKey: "B2SECRET",
    };
    const getUrl = createPresignedS3Url({
      config: b2Config,
      method: "GET",
      objectKey: "worlds/v2.zip",
      now: fixedDate,
    });
    const b2Parsed = new URL(getUrl);
    expect(b2Parsed.origin).toBe("https://s3.us-west-004.backblazeb2.com");
    expect(b2Parsed.searchParams.get("X-Amz-Credential")).toBe("B2KEY/20260501/us-west-004/s3/aws4_request");
  });

  it("enforces host-only presigned uploads, allows member downloads, verifies HEAD on commit, and prunes beyond 5 versions", async () => {
    const fixedNow = () => new Date("2026-05-01T12:00:00.000Z");
    const redis = createMemoryRedisAdapter(() => fixedNow().getTime());
    const host = await createMember(redis, {
      minecraftName: "HostAlice",
      role: "admin",
      canHost: true,
    });
    const guest = await createMember(redis, {
      minecraftName: "GuestBob",
      role: "member",
      canHost: false,
    });

    const bucketObjects = new Map<string, { size: number; sha256: string }>();
    const deletedKeys: string[] = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input.toString());
      const key = decodeURIComponent(url.pathname.replace(/^\/sharedcraft-worlds\//, ""));
      const method = (init?.method ?? "GET").toUpperCase();

      if (method === "HEAD") {
        const obj = bucketObjects.get(key);
        if (!obj) return new Response(null, { status: 404 });
        return new Response(null, {
          status: 200,
          headers: {
            "content-length": String(obj.size),
            "x-amz-meta-sha256": obj.sha256,
          },
        });
      }
      if (method === "DELETE") {
        deletedKeys.push(key);
        bucketObjects.delete(key);
        return new Response(null, { status: 204 });
      }
      return new Response("Unexpected", { status: 500 });
    };

    const s3Store = createS3ObjectStore(r2Config, mockFetch, fixedNow);
    const deps: CoordinatorDeps = {
      redis,
      rateLimiter: createMemoryRateLimiter(),
      minAppVersion: MIN_APP_VERSION,
      lockTtlMs: LOCK_TTL_MS,
      s3Store,
      requireDriveVerification: true,
      now: fixedNow,
    };

    // Host joins -> epoch 1
    const joinRes = await handleJoin(
      makeReq("/api/join", host.token, { address: "alice.gl.joinmc.link" }),
      deps
    );
    expect(joinRes.status).toBe(200);
    const joinData = await joinRes.json();
    const epoch = joinData.lock.epoch;

    // Guest trying to request upload -> 403
    const guestUp = await handleStorageTransfer(
      makeReq("/api/storage/transfer", guest.token, { purpose: "upload", epoch }),
      deps
    );
    expect(guestUp.status).toBe(403);

    // Host requests upload -> gets presigned R2 PUT URL
    const hostUp = await handleStorageTransfer(
      makeReq("/api/storage/transfer", host.token, {
        purpose: "upload",
        epoch,
        fileName: "world-v1.zip",
      }),
      deps
    );
    expect(hostUp.status).toBe(200);
    const upData = await hostUp.json();
    expect(upData.provider).toBe("r2");
    expect(upData.method).toBe("PUT");
    expect(upData.presignedUrl).toContain("X-Amz-Signature=");

    // Commit before object exists in bucket -> 422
    const sha1 = crypto.createHash("sha256").update("world-v1").digest("hex");
    const badCommit = await handleCommit(
      makeReq("/api/commit", host.token, {
        epoch,
        parent: 0,
        fileId: upData.fileId,
        sha256: sha1,
        size: 1234,
      }),
      deps
    );
    expect(badCommit.status).toBe(422);

    // Put object with wrong size -> 422
    bucketObjects.set(upData.fileId, { size: 999, sha256: sha1 });
    const wrongSizeCommit = await handleCommit(
      makeReq("/api/commit", host.token, {
        epoch,
        parent: 0,
        fileId: upData.fileId,
        sha256: sha1,
        size: 1234,
      }),
      deps
    );
    expect(wrongSizeCommit.status).toBe(422);

    // Fix size -> commit v1 succeeds!
    bucketObjects.set(upData.fileId, { size: 1234, sha256: sha1 });
    const v1Commit = await handleCommit(
      makeReq("/api/commit", host.token, {
        epoch,
        parent: 0,
        fileId: upData.fileId,
        sha256: sha1,
        size: 1234,
      }),
      deps
    );
    expect(v1Commit.status).toBe(200);

    // Guest can request presigned GET download for v1
    const guestDl = await handleStorageTransfer(
      makeReq("/api/storage/transfer", guest.token, {
        purpose: "download",
        fileId: upData.fileId,
      }),
      deps
    );
    expect(guestDl.status).toBe(200);
    const dlData = await guestDl.json();
    expect(dlData.provider).toBe("r2");
    expect(dlData.method).toBe("GET");
    expect(dlData.fileId).toBe(upData.fileId);

    // Commit v2..v6 -> v1 object must be permanently deleted after v6 commits
    for (let v = 2; v <= 6; v++) {
      const key = `worlds/v${v}.zip`;
      const sha = crypto.createHash("sha256").update(`world-v${v}`).digest("hex");
      bucketObjects.set(key, { size: 1000 + v, sha256: sha });
      const res = await handleCommit(
        makeReq("/api/commit", host.token, {
          epoch,
          parent: v - 1,
          fileId: key,
          sha256: sha,
          size: 1000 + v,
        }),
        deps
      );
      expect(res.status).toBe(200);
    }

    expect(deletedKeys).toContain(upData.fileId);
    expect(deletedKeys).toHaveLength(1);
  });
});
