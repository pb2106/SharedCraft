import crypto from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { APP_VERSION_HEADER, LOCK_TTL_MS, MIN_APP_VERSION } from "@sharedcraft/shared";
import {
  handleCommit,
  handleDriveOAuthCallback,
  handleDriveOAuthStart,
  handleDriveStatus,
  handleDriveToken,
  handleJoin,
  type CoordinatorDeps,
} from "./coordinator";
import type { DriveProvider } from "./drive";
import { createMember } from "./members";
import { createMemoryRateLimiter } from "./ratelimit";
import { REDIS_KEYS } from "./redis";
import { createMemoryRedisAdapter } from "./test-redis";

interface FakeDriveFile {
  id: string;
  size: number;
  sha256: string;
  trashed?: boolean;
}

function makeFakeDriveProvider(files: Map<string, FakeDriveFile>, deletedIds: string[]): DriveProvider {
  return {
    buildAuthUrl(state: string) {
      return `https://accounts.google.com/o/oauth2/v2/auth?state=${encodeURIComponent(state)}&scope=drive.file`;
    },
    async exchangeAuthCode(code: string) {
      if (code !== "valid-auth-code") throw new Error("Invalid code");
      return {
        accessToken: "ya29.initial-access-token",
        refreshToken: "1//super-secret-refresh-token",
        expiresIn: 3600,
      };
    },
    async refreshAccessToken(refreshToken: string) {
      if (refreshToken !== "1//super-secret-refresh-token") {
        throw new Error("Invalid refresh token");
      }
      return {
        accessToken: `ya29.short-lived-${crypto.randomBytes(4).toString("hex")}`,
        expiresIn: 3600,
      };
    },
    async ensureWorldFolder() {
      return "drive-folder-123";
    },
    async verifyUploadedFile(_accessToken, { fileId, expectedSha256, expectedSize }) {
      const f = files.get(fileId);
      if (!f || f.trashed) return { ok: false, reason: "File missing or trashed" };
      if (f.size !== expectedSize) return { ok: false, reason: "Size mismatch" };
      if (f.sha256.toLowerCase() !== expectedSha256.toLowerCase()) {
        return { ok: false, reason: "SHA-256 mismatch" };
      }
      return { ok: true };
    },
    async deleteFilePermanently(_accessToken, fileId) {
      deletedIds.push(fileId);
      files.delete(fileId);
    },
  };
}

function makeReq(
  url: string,
  options: { method?: string; token?: string; body?: unknown; accept?: string } = {}
): Request {
  const headers = new Headers();
  if (options.token) headers.set("authorization", `Bearer ${options.token}`);
  headers.set(APP_VERSION_HEADER, MIN_APP_VERSION);
  if (options.body !== undefined) headers.set("content-type", "application/json");
  if (options.accept) headers.set("accept", options.accept);
  return new Request(url, {
    method: options.method ?? (options.body !== undefined ? "POST" : "GET"),
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
}

describe("Phase 2 Server Drive OAuth, Token Broker, Verification & Retention", () => {
  let deps: CoordinatorDeps;
  let adminToken: string;
  let hostToken: string;
  let guestToken: string;
  let fakeFiles: Map<string, FakeDriveFile>;
  let deletedIds: string[];
  const origEncKey = process.env.DRIVE_TOKEN_ENCRYPTION_KEY;

  beforeEach(async () => {
    process.env.DRIVE_TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString("hex");
    fakeFiles = new Map();
    deletedIds = [];
    const redis = createMemoryRedisAdapter();
    deps = {
      redis,
      rateLimiter: createMemoryRateLimiter(),
      minAppVersion: MIN_APP_VERSION,
      lockTtlMs: LOCK_TTL_MS,
      now: () => new Date("2026-01-01T00:00:00.000Z"),
      driveProvider: makeFakeDriveProvider(fakeFiles, deletedIds),
      requireDriveVerification: true,
    };

    adminToken = (
      await createMember(redis, { minecraftName: "AdminMC", role: "admin", canHost: true })
    ).token;
    hostToken = (
      await createMember(redis, { minecraftName: "HostMC", role: "member", canHost: true })
    ).token;
    guestToken = (
      await createMember(redis, { minecraftName: "GuestMC", role: "member", canHost: false })
    ).token;
  });

  afterEach(() => {
    if (origEncKey === undefined) delete process.env.DRIVE_TOKEN_ENCRYPTION_KEY;
    else process.env.DRIVE_TOKEN_ENCRYPTION_KEY = origEncKey;
  });

  async function connectDriveViaOAuth() {
    const startRes = await handleDriveOAuthStart(
      makeReq("http://localhost/api/drive/oauth/start", { method: "POST", token: adminToken }),
      deps
    );
    expect(startRes.status).toBe(200);
    const { state } = await startRes.json();

    const cbRes = await handleDriveOAuthCallback(
      makeReq(`http://localhost/api/drive/oauth/callback?code=valid-auth-code&state=${state}`, {
        method: "GET",
        accept: "application/json",
      }),
      deps
    );
    expect(cbRes.status).toBe(200);
    return { state, status: await cbRes.json() };
  }

  it("completes admin-only OAuth once, encrypts refresh token at rest, and never exposes it", async () => {
    // Non-admin cannot start OAuth
    const denied = await handleDriveOAuthStart(
      makeReq("http://localhost/api/drive/oauth/start", { method: "POST", token: hostToken }),
      deps
    );
    expect(denied.status).toBe(403);

    const { state, status } = await connectDriveViaOAuth();
    expect(status.connected).toBe(true);
    expect(status.folderId).toBe("drive-folder-123");

    // Reusing the same OAuth state fails (strictly single-use CSRF protection)
    const replay = await handleDriveOAuthCallback(
      makeReq(`http://localhost/api/drive/oauth/callback?code=valid-auth-code&state=${state}`, {
        method: "GET",
      }),
      deps
    );
    expect(replay.status).toBe(400);

    // Stored Redis record must be encrypted (plaintext refresh token never stored)
    const rawConfig = await deps.redis.get(REDIS_KEYS.DRIVE_CONFIG);
    expect(rawConfig).toBeTruthy();
    expect(rawConfig).not.toContain("1//super-secret-refresh-token");

    // Status endpoint never leaks refresh token
    const statusRes = await handleDriveStatus(
      makeReq("http://localhost/api/drive/status", { token: guestToken }),
      deps
    );
    expect(statusRes.status).toBe(200);
    const statusBody = await statusRes.json();
    expect(statusBody.connected).toBe(true);
    expect(JSON.stringify(statusBody)).not.toContain("refresh");
  });

  it("issues download tokens to any member and upload tokens ONLY to the active host epoch", async () => {
    await connectDriveViaOAuth();

    // Guest can get download token
    const dlRes = await handleDriveToken(
      makeReq("http://localhost/api/drive/token", {
        token: guestToken,
        body: { purpose: "download" },
      }),
      deps
    );
    expect(dlRes.status).toBe(200);
    const dlBody = await dlRes.json();
    expect(dlBody.accessToken).toMatch(/^ya29\.short-lived-/);
    expect(dlBody.folderId).toBe("drive-folder-123");

    // Host acquires lock (epoch 1)
    const joinRes = await handleJoin(
      makeReq("http://localhost/api/join", {
        token: hostToken,
        body: { address: "host.gl.joinmc.link" },
      }),
      deps
    );
    expect((await joinRes.json()).role).toBe("host");

    // Guest cannot get upload token even with epoch 1
    const guestUp = await handleDriveToken(
      makeReq("http://localhost/api/drive/token", {
        token: guestToken,
        body: { purpose: "upload", epoch: 1 },
      }),
      deps
    );
    expect(guestUp.status).toBe(403);

    // Host with wrong epoch cannot get upload token
    const staleUp = await handleDriveToken(
      makeReq("http://localhost/api/drive/token", {
        token: hostToken,
        body: { purpose: "upload", epoch: 99 },
      }),
      deps
    );
    expect(staleUp.status).toBe(403);

    // Active host with matching epoch gets upload token
    const hostUp = await handleDriveToken(
      makeReq("http://localhost/api/drive/token", {
        token: hostToken,
        body: { purpose: "upload", epoch: 1 },
      }),
      deps
    );
    expect(hostUp.status).toBe(200);
    expect((await hostUp.json()).purpose).toBe("upload");
  });

  it("verifies uploaded file size and SHA-256 on Drive before committing", async () => {
    await connectDriveViaOAuth();
    await handleJoin(
      makeReq("http://localhost/api/join", {
        token: hostToken,
        body: { address: "host.gl.joinmc.link" },
      }),
      deps
    );

    const goodHash = "a".repeat(64);
    const wrongHash = "f".repeat(64);
    fakeFiles.set("file-v1", { id: "file-v1", size: 2048, sha256: goodHash });

    // Wrong SHA-256 rejected with 422
    const badHashRes = await handleCommit(
      makeReq("http://localhost/api/commit", {
        token: hostToken,
        body: { epoch: 1, parent: 0, fileId: "file-v1", sha256: wrongHash, size: 2048 },
      }),
      deps
    );
    expect(badHashRes.status).toBe(422);
    expect((await badHashRes.json()).code).toBe("UPLOAD_VERIFICATION_FAILED");

    // Wrong size rejected with 422
    const badSizeRes = await handleCommit(
      makeReq("http://localhost/api/commit", {
        token: hostToken,
        body: { epoch: 1, parent: 0, fileId: "file-v1", sha256: goodHash, size: 9999 },
      }),
      deps
    );
    expect(badSizeRes.status).toBe(422);

    // Matching size + SHA-256 succeeds
    const goodRes = await handleCommit(
      makeReq("http://localhost/api/commit", {
        token: hostToken,
        body: { epoch: 1, parent: 0, fileId: "file-v1", sha256: goodHash, size: 2048 },
      }),
      deps
    );
    expect(goodRes.status).toBe(200);
    expect((await goodRes.json()).version).toBe(1);
  });

  it("keeps the last 5 versions and deletes older Drive files permanently ONLY after a new commit", async () => {
    await connectDriveViaOAuth();
    await handleJoin(
      makeReq("http://localhost/api/join", {
        token: hostToken,
        body: { address: "host.gl.joinmc.link" },
      }),
      deps
    );

    // Commit versions 1..5 -> nothing deleted yet
    for (let v = 1; v <= 5; v++) {
      const hash = String(v).repeat(64);
      const fileId = `file-v${v}`;
      fakeFiles.set(fileId, { id: fileId, size: 1000 + v, sha256: hash });

      const res = await handleCommit(
        makeReq("http://localhost/api/commit", {
          token: hostToken,
          body: { epoch: 1, parent: v - 1, fileId, sha256: hash, size: 1000 + v },
        }),
        deps
      );
      expect(res.status).toBe(200);
    }
    expect(deletedIds).toEqual([]);

    // Failed commit #6 (wrong parent) must NOT delete file-v1
    fakeFiles.set("file-v6", { id: "file-v6", size: 1006, sha256: "6".repeat(64) });
    const failedV6 = await handleCommit(
      makeReq("http://localhost/api/commit", {
        token: hostToken,
        body: { epoch: 1, parent: 2, fileId: "file-v6", sha256: "6".repeat(64), size: 1006 },
      }),
      deps
    );
    expect(failedV6.status).toBe(409);
    expect(deletedIds).toEqual([]);

    // Successful commit #6 deletes file-v1 permanently and retains versions 2..6
    const okV6 = await handleCommit(
      makeReq("http://localhost/api/commit", {
        token: hostToken,
        body: { epoch: 1, parent: 5, fileId: "file-v6", sha256: "6".repeat(64), size: 1006 },
      }),
      deps
    );
    expect(okV6.status).toBe(200);
    expect(deletedIds).toEqual(["file-v1"]);

    const remainingHistory = await deps.redis.lrange(REDIS_KEYS.HISTORY, 0, -1);
    expect(remainingHistory.length).toBe(5);
    const versions = remainingHistory.map((r) => JSON.parse(r).version);
    expect(versions).toEqual([6, 5, 4, 3, 2]);
  });
});
