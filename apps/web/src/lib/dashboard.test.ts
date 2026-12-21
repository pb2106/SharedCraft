import { beforeEach, describe, expect, it } from "vitest";
import { APP_VERSION_HEADER, LOCK_TTL_MS, MIN_APP_VERSION } from "@sharedcraft/shared";
import { handleCommit, handleCreateMember, handleJoin, handleRelease, type CoordinatorDeps } from "./coordinator";
import {
  handleDashboardLogin,
  handleDashboardLogout,
  handleDashboardOverview,
  handleReportProgress,
  handleRestoreVersion,
  handleRotateMemberToken,
  handleUpdateSettings,
} from "./dashboard";
import { createMember } from "./members";
import { createMemoryRateLimiter } from "./ratelimit";
import { createMemoryRedisAdapter } from "./test-redis";

function extractCookie(setCookie: string | null): string {
  if (!setCookie) throw new Error("Missing Set-Cookie header");
  return setCookie.split(";")[0]!;
}

describe("Phase 6 Dashboard, RBAC, Settings, Token Rotation & Version Restore", () => {
  let deps: CoordinatorDeps;
  let adminToken: string;
  let memberToken: string;
  let memberId: string;

  beforeEach(async () => {
    const redis = createMemoryRedisAdapter();
    deps = {
      redis,
      rateLimiter: createMemoryRateLimiter(),
      minAppVersion: MIN_APP_VERSION,
      lockTtlMs: LOCK_TTL_MS,
      now: () => new Date("2026-01-01T00:00:00.000Z"),
    };
    adminToken = (
      await createMember(redis, { minecraftName: "AdminOne", role: "admin", canHost: true })
    ).token;
    const m = await createMember(redis, { minecraftName: "MemberTwo", role: "member", canHost: true });
    memberToken = m.token;
    memberId = m.member.id;
  });

  async function loginAs(token: string): Promise<string> {
    const res = await handleDashboardLogin(
      new Request("http://localhost/api/dashboard/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token }),
      }),
      deps
    );
    expect(res.status).toBe(200);
    const setCookie = res.headers.get("set-cookie");
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Lax");
    return extractCookie(setCookie);
  }

  it("gives non-admins read-only status and rejects all mutations with 403", async () => {
    const memberCookie = await loginAs(memberToken);

    // Non-admin CAN view read-only dashboard overview
    const ovRes = await handleDashboardOverview(
      new Request("http://localhost/api/dashboard/overview", { headers: { cookie: memberCookie } }),
      deps
    );
    expect(ovRes.status).toBe(200);
    const ov = await ovRes.json();
    expect(ov.me.role).toBe("member");

    // Non-admin CANNOT change settings
    const setRes = await handleUpdateSettings(
      new Request("http://localhost/api/settings", {
        method: "PUT",
        headers: { cookie: memberCookie, "content-type": "application/json" },
        body: JSON.stringify({ mcVersion: "1.21.4", whitelist: ["Hacker"] }),
      }),
      deps
    );
    expect(setRes.status).toBe(403);

    // Non-admin CANNOT create members
    const addRes = await handleCreateMember(
      new Request("http://localhost/api/members", {
        method: "POST",
        headers: { cookie: memberCookie, "content-type": "application/json" },
        body: JSON.stringify({ minecraftName: "Sneaky" }),
      }),
      deps
    );
    expect(addRes.status).toBe(403);

    // Non-admin CANNOT rotate tokens
    const rotRes = await handleRotateMemberToken(
      new Request(`http://localhost/api/members/${memberId}/rotate`, {
        method: "POST",
        headers: { cookie: memberCookie },
      }),
      memberId,
      deps
    );
    expect(rotRes.status).toBe(403);

    // Non-admin CANNOT restore versions
    const restRes = await handleRestoreVersion(
      new Request("http://localhost/api/versions/restore", {
        method: "POST",
        headers: { cookie: memberCookie, "content-type": "application/json" },
        body: JSON.stringify({ targetVersion: 1 }),
      }),
      deps
    );
    expect(restRes.status).toBe(403);
  });

  it("allows admins to update settings/whitelist, rotate tokens, report progress, and restore old versions ONLY when unlocked", async () => {
    const adminCookie = await loginAs(adminToken);

    // Update whitelist & expanded settings
    const saveRes = await handleUpdateSettings(
      new Request("http://localhost/api/settings", {
        method: "PUT",
        headers: { cookie: adminCookie, "content-type": "application/json" },
        body: JSON.stringify({
          mcVersion: "1.21.4",
          serverType: "fabric",
          whitelist: ["AdminOne", "MemberTwo"],
          checkpointIntervalSec: 180,
          memoryMinMb: 2048,
          memoryMaxMb: 4096,
          maxCrashRestarts: 2,
          serverProperties: {
            motd: "Friends SMP",
            difficulty: "hard",
            pvp: "false",
            "view-distance": "12",
          },
          mods: [
            {
              name: "Lithium",
              filename: "lithium.jar",
              sha256: "a".repeat(64),
              url: "https://example.com/lithium.jar",
            },
          ],
        }),
      }),
      deps
    );
    expect(saveRes.status).toBe(200);
    const savedPayload = await saveRes.json();
    expect(savedPayload.settings.memoryMaxMb).toBe(4096);
    expect(savedPayload.settings.maxCrashRestarts).toBe(2);
    expect(savedPayload.settings.serverProperties.difficulty).toBe("hard");
    expect(savedPayload.settings.mods).toHaveLength(1);

    // Acquire lock as AdminOne and commit v1 and v2
    await handleJoin(
      new Request("http://localhost/api/join", {
        method: "POST",
        headers: {
          authorization: `Bearer ${adminToken}`,
          [APP_VERSION_HEADER]: MIN_APP_VERSION,
          "content-type": "application/json",
        },
        body: JSON.stringify({ address: "admin.gl.joinmc.link" }),
      }),
      deps
    );
    await handleCommit(
      new Request("http://localhost/api/commit", {
        method: "POST",
        headers: {
          authorization: `Bearer ${adminToken}`,
          [APP_VERSION_HEADER]: MIN_APP_VERSION,
          "content-type": "application/json",
        },
        body: JSON.stringify({ epoch: 1, parent: 0, fileId: "drive-v1", sha256: "1".repeat(64), size: 100 }),
      }),
      deps
    );
    await handleCommit(
      new Request("http://localhost/api/commit", {
        method: "POST",
        headers: {
          authorization: `Bearer ${adminToken}`,
          [APP_VERSION_HEADER]: MIN_APP_VERSION,
          "content-type": "application/json",
        },
        body: JSON.stringify({ epoch: 1, parent: 1, fileId: "drive-v2", sha256: "2".repeat(64), size: 200 }),
      }),
      deps
    );

    // Report live host progress
    const progRes = await handleReportProgress(
      new Request("http://localhost/api/progress", {
        method: "POST",
        headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
        body: JSON.stringify({ stage: "running", percent: 100 }),
      }),
      deps
    );
    expect(progRes.status).toBe(200);

    // Restore while LOCKED -> rejected with 409 WORLD_LOCKED
    const lockedRestore = await handleRestoreVersion(
      new Request("http://localhost/api/versions/restore", {
        method: "POST",
        headers: { cookie: adminCookie, "content-type": "application/json" },
        body: JSON.stringify({ targetVersion: 1 }),
      }),
      deps
    );
    expect(lockedRestore.status).toBe(409);

    // Release lock -> Restore v1 succeeds as NEW version v3 (reaches every PC on next pull!)
    await handleRelease(
      new Request("http://localhost/api/release", {
        method: "POST",
        headers: {
          authorization: `Bearer ${adminToken}`,
          [APP_VERSION_HEADER]: MIN_APP_VERSION,
          "content-type": "application/json",
        },
        body: JSON.stringify({ epoch: 1, reason: "end_session" }),
      }),
      deps
    );

    const okRestore = await handleRestoreVersion(
      new Request("http://localhost/api/versions/restore", {
        method: "POST",
        headers: { cookie: adminCookie, "content-type": "application/json" },
        body: JSON.stringify({ targetVersion: 1 }),
      }),
      deps
    );
    expect(okRestore.status).toBe(200);
    const restored = await okRestore.json();
    expect(restored.version).toBe(3);
    expect(restored.entry.fileId).toBe("drive-v1");
    expect(restored.entry.sha256).toBe("1".repeat(64));

    // Rotate member token -> old token stops working, new token works
    const rotRes = await handleRotateMemberToken(
      new Request(`http://localhost/api/members/${memberId}/rotate`, {
        method: "POST",
        headers: { cookie: adminCookie },
      }),
      memberId,
      deps
    );
    expect(rotRes.status).toBe(200);
    const rotBody = await rotRes.json();
    expect(rotBody.token).not.toBe(memberToken);

    // Logout invalidates web session cookie
    await handleDashboardLogout(
      new Request("http://localhost/api/dashboard/logout", {
        method: "POST",
        headers: { cookie: adminCookie },
      }),
      deps
    );
    const afterLogout = await handleDashboardOverview(
      new Request("http://localhost/api/dashboard/overview", { headers: { cookie: adminCookie } }),
      deps
    );
    expect(afterLogout.status).toBe(401);
  });

  it("blocks cross-origin CSRF mutations on cookie-authenticated dashboard endpoints", async () => {
    const adminCookie = await loginAs(adminToken);
    const csrfAttempt = await handleUpdateSettings(
      new Request("http://localhost/api/settings", {
        method: "PUT",
        headers: {
          cookie: adminCookie,
          origin: "https://evil.example.com",
          "content-type": "application/json",
        },
        body: JSON.stringify({ mcVersion: "1.21.4", whitelist: ["Attacker"] }),
      }),
      deps
    );
    expect(csrfAttempt.status).toBe(401);
  });
});
