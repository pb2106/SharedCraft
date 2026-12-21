import { describe, expect, it } from "vitest";
import {
  CommitRequestSchema,
  CreateMemberRequestSchema,
  HeartbeatRequestSchema,
  JoinRequestSchema,
  ReleaseRequestSchema,
  compareSemver,
  isAppVersionSupported,
  parseSemver,
} from "./index.js";

describe("semver utilities", () => {
  it("parses valid semver strings", () => {
    expect(parseSemver("0.1.0")).toEqual([0, 1, 0]);
    expect(parseSemver("v1.2.3")).toEqual([1, 2, 3]);
    expect(parseSemver("2.10.4-beta.1")).toEqual([2, 10, 4]);
    expect(parseSemver("1")).toBeNull();
    expect(parseSemver("not-a-version")).toBeNull();
  });

  it("compares semver versions accurately", () => {
    expect(compareSemver("0.1.0", "0.1.0")).toBe(0);
    expect(compareSemver("0.1.0", "0.1.1")).toBe(-1);
    expect(compareSemver("0.2.0", "0.1.9")).toBe(1);
    expect(compareSemver("1.0.0", "0.99.99")).toBe(1);
  });

  it("enforces minimum app version", () => {
    expect(isAppVersionSupported("0.1.0", "0.1.0")).toBe(true);
    expect(isAppVersionSupported("0.2.0", "0.1.0")).toBe(true);
    expect(isAppVersionSupported("0.0.9", "0.1.0")).toBe(false);
    expect(isAppVersionSupported("", "0.1.0")).toBe(false);
    expect(isAppVersionSupported(null, "0.1.0")).toBe(false);
    expect(isAppVersionSupported("1", "0.1.0")).toBe(false);
  });
});

describe("API request schemas", () => {
  it("validates JoinRequestSchema", () => {
    expect(JoinRequestSchema.safeParse({ address: "play.example.gl.joinmc.link" }).success).toBe(true);
    expect(JoinRequestSchema.safeParse({ address: "127.0.0.1:25565" }).success).toBe(true);
    expect(JoinRequestSchema.safeParse({}).success).toBe(true);
    expect(JoinRequestSchema.safeParse({ address: "bad host with spaces" }).success).toBe(false);
  });

  it("validates HeartbeatRequestSchema and ReleaseRequestSchema", () => {
    expect(HeartbeatRequestSchema.safeParse({ epoch: 1 }).success).toBe(true);
    expect(HeartbeatRequestSchema.safeParse({ epoch: 0 }).success).toBe(false);
    expect(HeartbeatRequestSchema.safeParse({ epoch: -3 }).success).toBe(false);
    expect(HeartbeatRequestSchema.safeParse({ epoch: 1.5 }).success).toBe(false);
    expect(ReleaseRequestSchema.safeParse({ epoch: 5 }).success).toBe(true);
    expect(ReleaseRequestSchema.safeParse({}).success).toBe(false);
  });

  it("validates CommitRequestSchema and normalizes sha256 to lowercase", () => {
    const validHash = "A".repeat(64);
    const parsed = CommitRequestSchema.safeParse({
      epoch: 2,
      parent: 0,
      fileId: "drive-file-123",
      sha256: validHash,
      size: 1024,
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.sha256).toBe("a".repeat(64));
    }

    expect(
      CommitRequestSchema.safeParse({
        epoch: 2,
        parent: -1,
        fileId: "drive-file-123",
        sha256: validHash,
        size: 1024,
      }).success
    ).toBe(false);

    expect(
      CommitRequestSchema.safeParse({
        epoch: 2,
        parent: 0,
        fileId: "drive-file-123",
        sha256: "too-short",
        size: 1024,
      }).success
    ).toBe(false);
  });

  it("validates CreateMemberRequestSchema", () => {
    const res = CreateMemberRequestSchema.safeParse({ minecraftName: "Steve_123" });
    expect(res.success).toBe(true);
    if (res.success) {
      expect(res.data.role).toBe("member");
      expect(res.data.canHost).toBe(true);
    }
    expect(CreateMemberRequestSchema.safeParse({ minecraftName: "a" }).success).toBe(false);
    expect(CreateMemberRequestSchema.safeParse({ minecraftName: "bad name!" }).success).toBe(false);
  });
});

import { offlinePlayerUuid } from "./index.js";

describe("offlinePlayerUuid", () => {
  it("matches Minecraft Java Edition UUID v3 of OfflinePlayer:<name> and is case-sensitive", () => {
    expect(offlinePlayerUuid("Notch")).toBe("b50ad385-829d-3141-a216-7e7d7539ba7f");
    expect(offlinePlayerUuid("Notch")).not.toBe(offlinePlayerUuid("notch"));
    // Version 3 nibble and RFC 4122 variant nibble
    expect(offlinePlayerUuid("AliceMC")[14]).toBe("3");
    expect(["8", "9", "a", "b"]).toContain(offlinePlayerUuid("AliceMC")[19]);
  });
});

