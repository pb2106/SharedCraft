import { beforeEach, describe, expect, it } from "vitest";
import { APP_VERSION_HEADER, LOCK_TTL_MS, MIN_APP_VERSION, TICKET_TTL_MS } from "@sharedcraft/shared";
import {
  handleIssueTicket,
  handleJoin,
  handleRedeemTicket,
  handleRelease,
  type CoordinatorDeps,
} from "./coordinator";
import { createMember } from "./members";
import { createMemoryRateLimiter } from "./ratelimit";
import { createMemoryRedisAdapter } from "./test-redis";

function makeReq(url: string, token: string, body?: unknown): Request {
  const headers = new Headers();
  headers.set("authorization", `Bearer ${token}`);
  headers.set(APP_VERSION_HEADER, MIN_APP_VERSION);
  if (body !== undefined) headers.set("content-type", "application/json");
  return new Request(url, {
    method: "POST",
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

describe("Phase 4 Single-Use Join Tickets", () => {
  let nowMs: number;
  let deps: CoordinatorDeps;
  let hostToken: string;
  let guestToken: string;

  beforeEach(async () => {
    nowMs = Date.parse("2026-01-01T00:00:00.000Z");
    const redis = createMemoryRedisAdapter(() => nowMs);
    deps = {
      redis,
      rateLimiter: createMemoryRateLimiter(undefined, () => nowMs),
      minAppVersion: MIN_APP_VERSION,
      lockTtlMs: LOCK_TTL_MS,
      now: () => new Date(nowMs),
    };
    hostToken = (
      await createMember(redis, { minecraftName: "HostAlice", role: "member", canHost: true })
    ).token;
    guestToken = (
      await createMember(redis, { minecraftName: "GuestBob", role: "member", canHost: false })
    ).token;
  });

  it("rejects issuing a ticket when no host is active", async () => {
    const res = await handleIssueTicket(makeReq("http://localhost/api/tickets", guestToken), deps);
    expect(res.status).toBe(409);
  });

  it("issues a single-use 30s ticket bound to member & epoch, redeems once, and rejects reuse", async () => {
    await handleJoin(
      makeReq("http://localhost/api/join", hostToken, { address: "alice.gl.joinmc.link" }),
      deps
    );

    const issueRes = await handleIssueTicket(makeReq("http://localhost/api/tickets", guestToken), deps);
    expect(issueRes.status).toBe(200);
    const issued = await issueRes.json();
    expect(issued.epoch).toBe(1);
    expect(issued.hostAddress).toBe("alice.gl.joinmc.link");

    // Non-host cannot redeem tickets
    const guestRedeem = await handleRedeemTicket(
      makeReq("http://localhost/api/tickets/redeem", guestToken, { ticket: issued.ticket, epoch: 1 }),
      deps
    );
    expect(guestRedeem.status).toBe(403);

    // Host redeems ticket -> succeeds and returns exact member Minecraft name
    const okRedeem = await handleRedeemTicket(
      makeReq("http://localhost/api/tickets/redeem", hostToken, { ticket: issued.ticket, epoch: 1 }),
      deps
    );
    expect(okRedeem.status).toBe(200);
    const redeemed = await okRedeem.json();
    expect(redeemed.minecraftName).toBe("GuestBob");
    expect(redeemed.epoch).toBe(1);

    // Reusing the same ticket fails (strictly single-use)
    const reuse = await handleRedeemTicket(
      makeReq("http://localhost/api/tickets/redeem", hostToken, { ticket: issued.ticket, epoch: 1 }),
      deps
    );
    expect(reuse.status).toBe(401);
  });

  it("expires tickets after 30s and rejects tickets bound to a previous epoch", async () => {
    await handleJoin(
      makeReq("http://localhost/api/join", hostToken, { address: "alice.gl.joinmc.link" }),
      deps
    );

    const t1 = await (
      await handleIssueTicket(makeReq("http://localhost/api/tickets", guestToken), deps)
    ).json();

    // Advance past 30s TTL -> ticket expired
    nowMs += TICKET_TTL_MS + 1000;
    const expired = await handleRedeemTicket(
      makeReq("http://localhost/api/tickets/redeem", hostToken, { ticket: t1.ticket, epoch: 1 }),
      deps
    );
    expect(expired.status).toBe(401);

    // Issue ticket for epoch 1, then release & re-join (epoch 2) -> old epoch ticket rejected
    const t2 = await (
      await handleIssueTicket(makeReq("http://localhost/api/tickets", guestToken), deps)
    ).json();
    await handleRelease(makeReq("http://localhost/api/release", hostToken, { epoch: 1 }), deps);
    await handleJoin(
      makeReq("http://localhost/api/join", hostToken, { address: "alice.gl.joinmc.link" }),
      deps
    );

    const wrongEpoch = await handleRedeemTicket(
      makeReq("http://localhost/api/tickets/redeem", hostToken, { ticket: t2.ticket, epoch: 2 }),
      deps
    );
    expect(wrongEpoch.status).toBe(401);
  });
});
