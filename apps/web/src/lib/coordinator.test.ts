import { describe, expect, it, beforeEach } from "vitest";
import { APP_VERSION_HEADER, LOCK_TTL_MS, MIN_APP_VERSION } from "@sharedcraft/shared";
import {
  handleCommit,
  handleCreateMember,
  handleHeartbeat,
  handleJoin,
  handleListMembers,
  handleRelease,
  handleRevokeMember,
  handleStatus,
  type CoordinatorDeps,
} from "./coordinator";
import { createMember } from "./members";
import { createMemoryRateLimiter } from "./ratelimit";
import { REDIS_KEYS } from "./redis";
import { createMemoryRedisAdapter } from "./test-redis";

const VALID_SHA = "a".repeat(64);
const VALID_SHA_2 = "b".repeat(64);

function makeReq(
  url: string,
  options: {
    method?: string;
    token?: string;
    appVersion?: string | null;
    body?: unknown;
    ip?: string;
  } = {}
): Request {
  const headers = new Headers();
  if (options.token) headers.set("authorization", `Bearer ${options.token}`);
  if (options.appVersion !== null) {
    headers.set(APP_VERSION_HEADER, options.appVersion ?? MIN_APP_VERSION);
  }
  if (options.ip) headers.set("x-forwarded-for", options.ip);
  if (options.body !== undefined) headers.set("content-type", "application/json");

  return new Request(url, {
    method: options.method ?? (options.body !== undefined ? "POST" : "GET"),
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
}

describe("Phase 1 Coordinator API", () => {
  let currentTimeMs: number;
  let deps: CoordinatorDeps;
  let adminToken: string;
  let aliceToken: string;
  let bobToken: string;
  let guestOnlyToken: string;
  let aliceId: string;

  beforeEach(async () => {
    currentTimeMs = Date.parse("2026-01-01T00:00:00.000Z");
    const redis = createMemoryRedisAdapter(() => currentTimeMs);
    deps = {
      redis,
      rateLimiter: createMemoryRateLimiter(undefined, () => currentTimeMs),
      minAppVersion: MIN_APP_VERSION,
      lockTtlMs: LOCK_TTL_MS,
      now: () => new Date(currentTimeMs),
    };

    const admin = await createMember(redis, {
      minecraftName: "AdminUser",
      role: "admin",
      canHost: true,
    });
    const alice = await createMember(redis, {
      minecraftName: "AliceMC",
      role: "member",
      canHost: true,
    });
    const bob = await createMember(redis, {
      minecraftName: "BobMC",
      role: "member",
      canHost: true,
    });
    const guest = await createMember(redis, {
      minecraftName: "GuestOnly",
      role: "member",
      canHost: false,
    });

    adminToken = admin.token;
    aliceToken = alice.token;
    aliceId = alice.member.id;
    bobToken = bob.token;
    guestOnlyToken = guest.token;
  });

  it("allows two simultaneous joins and gives exactly one host and one guest", async () => {
    const [resA, resB] = await Promise.all([
      handleJoin(
        makeReq("http://localhost/api/join", {
          token: aliceToken,
          body: { address: "alice.gl.joinmc.link" },
        }),
        deps
      ),
      handleJoin(
        makeReq("http://localhost/api/join", {
          token: bobToken,
          body: { address: "bob.gl.joinmc.link" },
        }),
        deps
      ),
    ]);

    expect(resA.status).toBe(200);
    expect(resB.status).toBe(200);

    const bodyA = await resA.json();
    const bodyB = await resB.json();

    const roles = [bodyA.role, bodyB.role].sort();
    expect(roles).toEqual(["guest", "host"]);
    expect(bodyA.lock.epoch).toBe(1);
    expect(bodyB.lock.epoch).toBe(1);
    expect(bodyA.lock.host).toBe(bodyB.lock.host);
  });

  it("rejects stale epochs on heartbeat, commit, and release", async () => {
    // Alice acquires lock (epoch 1)
    const join1 = await (
      await handleJoin(
        makeReq("http://localhost/api/join", {
          token: aliceToken,
          body: { address: "alice.gl.joinmc.link" },
        }),
        deps
      )
    ).json();
    expect(join1.role).toBe("host");
    expect(join1.lock.epoch).toBe(1);

    // Alice releases lock, Bob claims lock (epoch 2)
    const rel = await handleRelease(
      makeReq("http://localhost/api/release", { token: aliceToken, body: { epoch: 1 } }),
      deps
    );
    expect(rel.status).toBe(200);

    const join2 = await (
      await handleJoin(
        makeReq("http://localhost/api/join", {
          token: bobToken,
          body: { address: "bob.gl.joinmc.link" },
        }),
        deps
      )
    ).json();
    expect(join2.role).toBe("host");
    expect(join2.lock.epoch).toBe(2);

    // Alice tries to use stale epoch 1 -> rejected with 409
    const staleHb = await handleHeartbeat(
      makeReq("http://localhost/api/heartbeat", { token: aliceToken, body: { epoch: 1 } }),
      deps
    );
    expect(staleHb.status).toBe(409);

    const staleCommit = await handleCommit(
      makeReq("http://localhost/api/commit", {
        token: aliceToken,
        body: { epoch: 1, parent: 0, fileId: "f1", sha256: VALID_SHA, size: 512 },
      }),
      deps
    );
    expect(staleCommit.status).toBe(409);

    const staleRelease = await handleRelease(
      makeReq("http://localhost/api/release", { token: aliceToken, body: { epoch: 1 } }),
      deps
    );
    expect(staleRelease.status).toBe(409);

    // Bob using wrong epoch 1 is also rejected
    const wrongEpochHb = await handleHeartbeat(
      makeReq("http://localhost/api/heartbeat", { token: bobToken, body: { epoch: 1 } }),
      deps
    );
    expect(wrongEpochHb.status).toBe(409);
  });

  it("rejects wrong parent version on commit and accepts sequential parent versions", async () => {
    await handleJoin(
      makeReq("http://localhost/api/join", {
        token: aliceToken,
        body: { address: "alice.gl.joinmc.link" },
      }),
      deps
    );

    // Wrong parent (1 when latest is 0) -> 409 PARENT_MISMATCH
    const badParent = await handleCommit(
      makeReq("http://localhost/api/commit", {
        token: aliceToken,
        body: { epoch: 1, parent: 1, fileId: "file-1", sha256: VALID_SHA, size: 1000 },
      }),
      deps
    );
    expect(badParent.status).toBe(409);
    expect((await badParent.json()).code).toBe("PARENT_MISMATCH");

    // Correct parent 0 -> version 1
    const c1 = await handleCommit(
      makeReq("http://localhost/api/commit", {
        token: aliceToken,
        body: { epoch: 1, parent: 0, fileId: "file-1", sha256: VALID_SHA, size: 1000 },
      }),
      deps
    );
    expect(c1.status).toBe(200);
    const c1Body = await c1.json();
    expect(c1Body.version).toBe(1);
    expect(c1Body.entry.size).toBe(1000);

    // Duplicate parent 0 -> rejected
    const dupParent = await handleCommit(
      makeReq("http://localhost/api/commit", {
        token: aliceToken,
        body: { epoch: 1, parent: 0, fileId: "file-2", sha256: VALID_SHA_2, size: 1200 },
      }),
      deps
    );
    expect(dupParent.status).toBe(409);

    // Correct parent 1 -> version 2
    const c2 = await handleCommit(
      makeReq("http://localhost/api/commit", {
        token: aliceToken,
        body: { epoch: 1, parent: 1, fileId: "file-2", sha256: VALID_SHA_2, size: 1200 },
      }),
      deps
    );
    expect(c2.status).toBe(200);
    expect((await c2.json()).version).toBe(2);

    // Status reflects latest version 2
    const status = await (
      await handleStatus(makeReq("http://localhost/api/status", { token: bobToken }), deps)
    ).json();
    expect(status.latest.version).toBe(2);
    expect(status.lock.hostName).toBe("AliceMC");
  });

  it("allows claiming an expired lock with an incremented epoch", async () => {
    const joinA = await (
      await handleJoin(
        makeReq("http://localhost/api/join", {
          token: aliceToken,
          body: { address: "alice.gl.joinmc.link" },
        }),
        deps
      )
    ).json();
    expect(joinA.role).toBe("host");
    expect(joinA.lock.epoch).toBe(1);

    // Heartbeat at +60s extends lock TTL
    currentTimeMs += 60_000;
    const hb = await handleHeartbeat(
      makeReq("http://localhost/api/heartbeat", { token: aliceToken, body: { epoch: 1 } }),
      deps
    );
    expect(hb.status).toBe(200);

    // Advance 100s (within 120s TTL) -> Bob still cannot claim
    currentTimeMs += 100_000;
    const joinEarly = await (
      await handleJoin(
        makeReq("http://localhost/api/join", {
          token: bobToken,
          body: { address: "bob.gl.joinmc.link" },
        }),
        deps
      )
    ).json();
    expect(joinEarly.role).toBe("guest");

    // Advance another 25s (past 120s TTL since last heartbeat) -> Bob claims lock with epoch 2
    currentTimeMs += 25_000;
    const joinExpired = await (
      await handleJoin(
        makeReq("http://localhost/api/join", {
          token: bobToken,
          body: { address: "bob.gl.joinmc.link" },
        }),
        deps
      )
    ).json();
    expect(joinExpired.role).toBe("host");
    expect(joinExpired.lock.epoch).toBe(2);
    expect(joinExpired.lock.hostName).toBe("BobMC");
  });

  it("keeps canHost=false members as guests even when unlocked", async () => {
    const res = await handleJoin(
      makeReq("http://localhost/api/join", {
        token: guestOnlyToken,
        body: {},
      }),
      deps
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.role).toBe("guest");
    expect(body.lock).toBeNull();
  });

  it("stores only token hashes and immediately blocks revoked members", async () => {
    // Plaintext token must never appear in stored Redis records
    const allMembersRaw = await deps.redis.hgetall(REDIS_KEYS.MEMBERS);
    expect(JSON.stringify(allMembersRaw)).not.toContain(aliceToken);

    // Non-admin cannot revoke
    const forbidden = await handleRevokeMember(
      makeReq(`http://localhost/api/members/${aliceId}/revoke`, {
        method: "POST",
        token: bobToken,
      }),
      aliceId,
      deps
    );
    expect(forbidden.status).toBe(403);

    // Admin revokes Alice
    const revoked = await handleRevokeMember(
      makeReq(`http://localhost/api/members/${aliceId}/revoke`, {
        method: "POST",
        token: adminToken,
      }),
      aliceId,
      deps
    );
    expect(revoked.status).toBe(200);
    expect((await revoked.json()).member.revoked).toBe(true);

    // Alice's token is now rejected with 401
    const denied = await handleStatus(
      makeReq("http://localhost/api/status", { token: aliceToken }),
      deps
    );
    expect(denied.status).toBe(401);
  });

  it("allows admins to create and list members without exposing tokenHash", async () => {
    const createRes = await handleCreateMember(
      makeReq("http://localhost/api/members", {
        token: adminToken,
        body: { minecraftName: "Charlie99", role: "member", canHost: false },
      }),
      deps
    );
    expect(createRes.status).toBe(201);
    const created = await createRes.json();
    expect(created.token).toMatch(/^sc_/);
    expect(created.member.tokenHash).toBeUndefined();

    // New member can authenticate immediately
    const statusRes = await handleStatus(
      makeReq("http://localhost/api/status", { token: created.token }),
      deps
    );
    expect(statusRes.status).toBe(200);

    const listRes = await handleListMembers(
      makeReq("http://localhost/api/members", { token: adminToken }),
      deps
    );
    expect(listRes.status).toBe(200);
    const listBody = await listRes.json();
    expect(listBody.members.length).toBe(5);
    for (const m of listBody.members) {
      expect(m.tokenHash).toBeUndefined();
    }
  });

  it("rejects missing or outdated x-app-version with HTTP 426 and clear update message", async () => {
    const outdated = await handleStatus(
      makeReq("http://localhost/api/status", { token: aliceToken, appVersion: "0.0.9" }),
      deps
    );
    expect(outdated.status).toBe(426);
    const outdatedBody = await outdated.json();
    expect(outdatedBody.code).toBe("APP_VERSION_OUTDATED");
    expect(outdatedBody.minVersion).toBe(MIN_APP_VERSION);
    expect(outdatedBody.error).toContain("update");

    const missing = await handleStatus(
      makeReq("http://localhost/api/status", { token: aliceToken, appVersion: null }),
      deps
    );
    expect(missing.status).toBe(426);
  });

  it("validates every request body and rejects malformed payloads with HTTP 400", async () => {
    const badJoin = await handleJoin(
      makeReq("http://localhost/api/join", { token: aliceToken, body: { address: "not valid!" } }),
      deps
    );
    expect(badJoin.status).toBe(400);

    const badHb = await handleHeartbeat(
      makeReq("http://localhost/api/heartbeat", { token: aliceToken, body: { epoch: -1 } }),
      deps
    );
    expect(badHb.status).toBe(400);

    const badCommit = await handleCommit(
      makeReq("http://localhost/api/commit", {
        token: aliceToken,
        body: { epoch: 1, parent: 0, fileId: "", sha256: "short", size: -5 },
      }),
      deps
    );
    expect(badCommit.status).toBe(400);

    const badRelease = await handleRelease(
      makeReq("http://localhost/api/release", { token: aliceToken, body: {} }),
      deps
    );
    expect(badRelease.status).toBe(400);
  });

  it("rate limits endpoints and returns HTTP 429 with rate-limit headers", async () => {
    deps.rateLimiter = createMemoryRateLimiter(
      { status: { max: 2, windowMs: 60_000 } },
      () => currentTimeMs
    );

    const r1 = await handleStatus(makeReq("http://localhost/api/status", { token: aliceToken }), deps);
    const r2 = await handleStatus(makeReq("http://localhost/api/status", { token: aliceToken }), deps);
    const r3 = await handleStatus(makeReq("http://localhost/api/status", { token: aliceToken }), deps);

    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(r3.status).toBe(429);
    expect(r3.headers.get("X-RateLimit-Limit")).toBe("2");
    expect(r3.headers.get("X-RateLimit-Remaining")).toBe("0");
    expect(r3.headers.get("Retry-After")).toBeTruthy();
  });
});
