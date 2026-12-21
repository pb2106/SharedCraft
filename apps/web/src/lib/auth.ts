import crypto from "node:crypto";
import {
  MemberRecordSchema,
  type MemberRecord,
  type PublicMember,
} from "@sharedcraft/shared";
import { REDIS_KEYS, type RedisAdapter } from "./redis";

export function generateMemberToken(): string {
  return `sc_${crypto.randomBytes(32).toString("base64url")}`;
}

export function hashToken(token: string): string {
  return crypto.createHash("sha256").update(token, "utf8").digest("hex");
}

export function verifyTokenHash(token: string, expectedHash: string): boolean {
  const actual = Buffer.from(hashToken(token), "hex");
  const expected = Buffer.from(expectedHash, "hex");
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

export function toPublicMember(member: MemberRecord): PublicMember {
  const { tokenHash: _omit, ...pub } = member;
  return pub;
}

export function extractBearerToken(req: Request): string | null {
  const header = req.headers.get("authorization");
  if (!header) return null;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match?.[1] ?? null;
}

/**
 * Optionally bootstraps the very first admin member from environment variables
 * if Redis currently has zero members. Never logs or exposes the token.
 */
export async function ensureBootstrapAdmin(
  redis: RedisAdapter,
  now: () => Date = () => new Date()
): Promise<void> {
  const bootstrapToken = process.env.BOOTSTRAP_ADMIN_TOKEN?.trim();
  if (!bootstrapToken) return;

  const existingCount = await redis.hlen(REDIS_KEYS.MEMBERS);
  if (existingCount > 0) return;

  const minecraftName = (process.env.BOOTSTRAP_ADMIN_NAME?.trim() || "Admin").slice(0, 16);
  const id = crypto.randomUUID();
  const tokenHash = hashToken(bootstrapToken);
  const record: MemberRecord = {
    id,
    minecraftName,
    tokenHash,
    role: "admin",
    canHost: true,
    revoked: false,
    createdAt: now().toISOString(),
  };

  await redis.hset(REDIS_KEYS.MEMBERS, id, JSON.stringify(record));
  await redis.hset(REDIS_KEYS.TOKEN_INDEX, tokenHash, id);
}

export async function authenticateRequest(
  req: Request,
  redis: RedisAdapter
): Promise<MemberRecord | null> {
  await ensureBootstrapAdmin(redis);

  const token = extractBearerToken(req);
  if (!token) return null;

  const tokenHash = hashToken(token);
  const memberId = await redis.hget(REDIS_KEYS.TOKEN_INDEX, tokenHash);
  if (!memberId) return null;

  const raw = await redis.hget(REDIS_KEYS.MEMBERS, memberId);
  if (!raw) return null;

  const parsed = MemberRecordSchema.safeParse(JSON.parse(raw));
  if (!parsed.success) return null;

  const member = parsed.data;
  if (member.revoked) return null;
  if (!verifyTokenHash(token, member.tokenHash)) return null;

  return member;
}
