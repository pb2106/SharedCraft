import { beforeEach, describe, expect, it } from "vitest";
import { APP_VERSION_HEADER, LOCK_TTL_MS, MIN_APP_VERSION } from "@sharedcraft/shared";
import {
  handleCommit,
  handleHeartbeat,
  handleIssueTicket,
  handleJoin,
  handleRedeemTicket,
  handleRelease,
  handleRevokeMember,
  handleStatus,
  type CoordinatorDeps,
} from "./coordinator";
import { handleRestoreVersion } from "./dashboard";
import { createMember } from "./members";
import { createMemoryRateLimiter } from "./ratelimit";
import { createMemoryRedisAdapter } from "./test-redis";

function req(url: string, token: string, body?: unknown, method = "POST"): Request {
  const headers = new Headers();
  headers.set("authorization", `Bearer ${token}`);
  headers.set(APP_VERSION_HEADER, MIN_APP_VERSION);
  if (body !== undefined) headers.set("content-type", "application/json");
  return new Request(url, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

describe("Chaos Engineering & High-Concurrency Stress Tests", () => {
  let nowMs: number;
  let deps: CoordinatorDeps;
  let adminToken: string;
  let memberTokens: Array<{ id: string; name: string; token: string }>;

  beforeEach(async () => {
    nowMs = Date.parse("2026-06-01T00:00:00.000Z");
    const redis = createMemoryRedisAdapter(() => nowMs);
    deps = {
      redis,
      rateLimiter: createMemoryRateLimiter(
        {
          unauth: { max: 500, windowMs: 60_000 },
          join: { max: 100, windowMs: 60_000 },
          ticket: { max: 100, windowMs: 60_000 },
          commit: { max: 100, windowMs: 60_000 },
          heartbeat: { max: 100, windowMs: 60_000 },
        },
        () => nowMs
      ),
      minAppVersion: MIN_APP_VERSION,
      lockTtlMs: LOCK_TTL_MS,
      now: () => new Date(nowMs),
    };

    const admin = await createMember(redis, {
      minecraftName: "ChaosAdmin",
      role: "admin",
      canHost: true,
    });
    adminToken = admin.token;

    memberTokens = [];
    for (let i = 1; i <= 10; i++) {
      const m = await createMember(redis, {
        minecraftName: `Player_${i}`,
        role: "member",
        canHost: true,
      });
      memberTokens.push({ id: m.member.id, name: m.member.minecraftName, token: m.token });
    }
  });

  it("10-way thundering-herd simultaneous join storm yields strictly 1 host and 9 guests", async () => {
    const responses = await Promise.all(
      memberTokens.map((m, idx) =>
        handleJoin(
          req("http://localhost/api/join", m.token, { address: `player${idx + 1}.gl.joinmc.link` }),
          deps
        )
      )
    );

    const bodies = await Promise.all(responses.map((r) => r.json()));
    const hosts = bodies.filter((b) => b.role === "host");
    const guests = bodies.filter((b) => b.role === "guest");

    expect(hosts.length).toBe(1);
    expect(guests.length).toBe(9);
    const winningHostId = hosts[0].lock.host;
    for (const b of bodies) {
      expect(b.lock.host).toBe(winningHostId);
      expect(b.lock.epoch).toBe(1);
    }
  });

  it("split-brain storm: stale epoch host is 100% rejected across concurrent heartbeats & commits while new host advances cleanly", async () => {
    const p1 = memberTokens[0]!;
    const p2 = memberTokens[1]!;

    // P1 acquires epoch 1
    await handleJoin(req("http://localhost/api/join", p1.token, { address: "p1.gl.joinmc.link" }), deps);

    // Lock expires after 120s -> P2 takes over with epoch 2
    nowMs += LOCK_TTL_MS + 1000;
    const j2 = await (
      await handleJoin(req("http://localhost/api/join", p2.token, { address: "p2.gl.joinmc.link" }), deps)
    ).json();
    expect(j2.role).toBe("host");
    expect(j2.lock.epoch).toBe(2);

    // P1 wakes up from sleep/network partition and spams stale heartbeats & commits concurrently with P2's real commit
    const [staleHb, staleCommit, staleRelease, validCommit] = await Promise.all([
      handleHeartbeat(req("http://localhost/api/heartbeat", p1.token, { epoch: 1 }), deps),
      handleCommit(
        req("http://localhost/api/commit", p1.token, {
          epoch: 1,
          parent: 0,
          fileId: "stale-evil",
          sha256: "e".repeat(64),
          size: 500,
        }),
        deps
      ),
      handleRelease(req("http://localhost/api/release", p1.token, { epoch: 1 }), deps),
      handleCommit(
        req("http://localhost/api/commit", p2.token, {
          epoch: 2,
          parent: 0,
          fileId: "valid-v1",
          sha256: "1".repeat(64),
          size: 1000,
        }),
        deps
      ),
    ]);

    expect(staleHb.status).toBe(409);
    expect(staleCommit.status).toBe(409);
    expect(staleRelease.status).toBe(409);
    expect(validCommit.status).toBe(200);

    const status = await (
      await handleStatus(req("http://localhost/api/status", p2.token, undefined, "GET"), deps)
    ).json();
    expect(status.latest.fileId).toBe("valid-v1");
    expect(status.latest.version).toBe(1);
  });

  it("10-way concurrent ticket replay storm allows strictly 1 redemption and rejects 9", async () => {
    const host = memberTokens[0]!;
    const guest = memberTokens[1]!;

    await handleJoin(req("http://localhost/api/join", host.token, { address: "h.gl.joinmc.link" }), deps);
    const issued = await (
      await handleIssueTicket(req("http://localhost/api/tickets", guest.token, {}), deps)
    ).json();

    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        handleRedeemTicket(
          req("http://localhost/api/tickets/redeem", host.token, { ticket: issued.ticket, epoch: 1 }),
          deps
        )
      )
    );

    const okCount = results.filter((r) => r.status === 200).length;
    const failCount = results.filter((r) => r.status === 401).length;
    expect(okCount).toBe(1);
    expect(failCount).toBe(9);
  });

  it("revoking an active host mid-session immediately kills their ability to renew or commit, and allows takeover after expiry", async () => {
    const rogue = memberTokens[0]!;
    const savior = memberTokens[1]!;

    await handleJoin(req("http://localhost/api/join", rogue.token, { address: "rogue.gl.joinmc.link" }), deps);

    // Admin revokes rogue host mid-session
    const rev = await handleRevokeMember(
      req(`http://localhost/api/members/${rogue.id}/revoke`, adminToken),
      rogue.id,
      deps
    );
    expect(rev.status).toBe(200);

    // Rogue host is immediately locked out of heartbeat & commit
    const hb = await handleHeartbeat(req("http://localhost/api/heartbeat", rogue.token, { epoch: 1 }), deps);
    expect(hb.status).toBe(401);

    const cm = await handleCommit(
      req("http://localhost/api/commit", rogue.token, {
        epoch: 1,
        parent: 0,
        fileId: "rogue-file",
        sha256: "f".repeat(64),
        size: 123,
      }),
      deps
    );
    expect(cm.status).toBe(401);

    // Once rogue's unrenewed lock expires, savior cleanly takes over with epoch 2
    nowMs += LOCK_TTL_MS + 1000;
    const takeover = await (
      await handleJoin(req("http://localhost/api/join", savior.token, { address: "savior.gl.joinmc.link" }), deps)
    ).json();
    expect(takeover.role).toBe("host");
    expect(takeover.lock.epoch).toBe(2);
  });

  it("rejects version restore while locked and succeeds atomically the instant the lock is released", async () => {
    const host = memberTokens[0]!;
    await handleJoin(req("http://localhost/api/join", host.token, { address: "h.gl.joinmc.link" }), deps);
    await handleCommit(
      req("http://localhost/api/commit", host.token, {
        epoch: 1,
        parent: 0,
        fileId: "v1",
        sha256: "1".repeat(64),
        size: 100,
      }),
      deps
    );
    await handleCommit(
      req("http://localhost/api/commit", host.token, {
        epoch: 1,
        parent: 1,
        fileId: "v2",
        sha256: "2".repeat(64),
        size: 200,
      }),
      deps
    );

    // Locked -> 409
    const rLocked = await handleRestoreVersion(
      req("http://localhost/api/versions/restore", adminToken, { targetVersion: 1 }),
      deps
    );
    expect(rLocked.status).toBe(409);

    // Released -> 200 as v3
    await handleRelease(req("http://localhost/api/release", host.token, { epoch: 1 }), deps);
    const rOk = await handleRestoreVersion(
      req("http://localhost/api/versions/restore", adminToken, { targetVersion: 1 }),
      deps
    );
    expect(rOk.status).toBe(200);
    expect((await rOk.json()).version).toBe(3);
  });
});
