import Redis from "ioredis";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { APP_VERSION_HEADER, MIN_APP_VERSION } from "@sharedcraft/shared";
import {
  handleCommit,
  handleHeartbeat,
  handleJoin,
  handleRelease,
  type CoordinatorDeps,
} from "./coordinator";
import { createMember } from "./members";
import { createMemoryRateLimiter } from "./ratelimit";
import { createIoRedisAdapter } from "./test-redis";

const REDIS_URL = process.env.TEST_REDIS_URL;
const VALID_SHA = "c".repeat(64);

function makeReq(url: string, token: string, body: unknown): Request {
  return new Request(url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      [APP_VERSION_HEADER]: MIN_APP_VERSION,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

describe.skipIf(!REDIS_URL)("Real Redis Lua script atomicity tests", () => {
  let client: Redis;
  let deps: CoordinatorDeps;
  let aliceToken: string;
  let bobToken: string;

  beforeAll(() => {
    client = new Redis(REDIS_URL!);
  });

  afterAll(async () => {
    await client.quit();
  });

  beforeEach(async () => {
    await client.flushdb();
    const redis = createIoRedisAdapter(client);
    deps = {
      redis,
      rateLimiter: createMemoryRateLimiter(),
      minAppVersion: MIN_APP_VERSION,
      lockTtlMs: 600, // short TTL so we can test real Redis PX expiration
      now: () => new Date(),
    };
    aliceToken = (
      await createMember(redis, { minecraftName: "AliceMC", role: "member", canHost: true })
    ).token;
    bobToken = (
      await createMember(redis, { minecraftName: "BobMC", role: "member", canHost: true })
    ).token;
  });

  it("enforces atomic join, stale epoch rejection, parent check, and real TTL expiry in Redis Lua", async () => {
    // 1. Two simultaneous joins -> exactly one host
    const [r1, r2] = await Promise.all([
      handleJoin(makeReq("http://localhost/api/join", aliceToken, { address: "a.gl.joinmc.link" }), deps),
      handleJoin(makeReq("http://localhost/api/join", bobToken, { address: "b.gl.joinmc.link" }), deps),
    ]);
    const b1 = await r1.json();
    const b2 = await r2.json();
    expect([b1.role, b2.role].sort()).toEqual(["guest", "host"]);

    const hostToken = b1.role === "host" ? aliceToken : bobToken;
    const guestToken = b1.role === "host" ? bobToken : aliceToken;
    const epoch1 = b1.lock.epoch;
    expect(epoch1).toBe(1);

    // 2. Wrong parent rejected, right parent succeeds
    const badParent = await handleCommit(
      makeReq("http://localhost/api/commit", hostToken, {
        epoch: epoch1,
        parent: 5,
        fileId: "f1",
        sha256: VALID_SHA,
        size: 123,
      }),
      deps
    );
    expect(badParent.status).toBe(409);

    const goodCommit = await handleCommit(
      makeReq("http://localhost/api/commit", hostToken, {
        epoch: epoch1,
        parent: 0,
        fileId: "f1",
        sha256: VALID_SHA,
        size: 123,
      }),
      deps
    );
    expect(goodCommit.status).toBe(200);
    expect((await goodCommit.json()).version).toBe(1);

    // 3. Wait for real Redis PX TTL (600ms) to expire
    await new Promise((resolve) => setTimeout(resolve, 750));

    // 4. Guest claims expired lock -> gets epoch 2
    const takeover = await (
      await handleJoin(
        makeReq("http://localhost/api/join", guestToken, { address: "new.gl.joinmc.link" }),
        deps
      )
    ).json();
    expect(takeover.role).toBe("host");
    expect(takeover.lock.epoch).toBe(2);

    // 5. Old host's stale epoch 1 is rejected on heartbeat, commit, and release
    const staleHb = await handleHeartbeat(
      makeReq("http://localhost/api/heartbeat", hostToken, { epoch: 1 }),
      deps
    );
    expect(staleHb.status).toBe(409);

    const staleCommit = await handleCommit(
      makeReq("http://localhost/api/commit", hostToken, {
        epoch: 1,
        parent: 1,
        fileId: "f2",
        sha256: VALID_SHA,
        size: 456,
      }),
      deps
    );
    expect(staleCommit.status).toBe(409);

    const staleRelease = await handleRelease(
      makeReq("http://localhost/api/release", hostToken, { epoch: 1 }),
      deps
    );
    expect(staleRelease.status).toBe(409);
  });
});
