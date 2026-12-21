import crypto from "node:crypto";
import {
  MemberRecordSchema,
  type CreateMemberRequest,
  type MemberRecord,
  type PublicMember,
} from "@sharedcraft/shared";
import { generateMemberToken, hashToken, toPublicMember } from "./auth";
import { REDIS_KEYS, type RedisAdapter } from "./redis";

export async function createMember(
  redis: RedisAdapter,
  input: CreateMemberRequest,
  options?: { now?: () => Date; tokenOverride?: string }
): Promise<{ member: PublicMember; token: string }> {
  const now = options?.now ?? (() => new Date());
  const token = options?.tokenOverride ?? generateMemberToken();
  const tokenHash = hashToken(token);
  const id = crypto.randomUUID();

  const record: MemberRecord = {
    id,
    minecraftName: input.minecraftName,
    tokenHash,
    role: input.role,
    canHost: input.canHost,
    revoked: false,
    createdAt: now().toISOString(),
  };

  await redis.hset(REDIS_KEYS.MEMBERS, id, JSON.stringify(record));
  await redis.hset(REDIS_KEYS.TOKEN_INDEX, tokenHash, id);

  return { member: toPublicMember(record), token };
}

export async function listMembers(redis: RedisAdapter): Promise<PublicMember[]> {
  const all = await redis.hgetall(REDIS_KEYS.MEMBERS);
  if (!all) return [];

  const members: PublicMember[] = [];
  for (const raw of Object.values(all)) {
    const parsed = MemberRecordSchema.safeParse(JSON.parse(raw));
    if (parsed.success) {
      members.push(toPublicMember(parsed.data));
    }
  }
  return members.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export async function revokeMember(
  redis: RedisAdapter,
  memberId: string,
  now: () => Date = () => new Date()
): Promise<PublicMember | null> {
  const raw = await redis.hget(REDIS_KEYS.MEMBERS, memberId);
  if (!raw) return null;

  const parsed = MemberRecordSchema.safeParse(JSON.parse(raw));
  if (!parsed.success) return null;

  const member = parsed.data;
  const updated: MemberRecord = {
    ...member,
    revoked: true,
    revokedAt: member.revokedAt ?? now().toISOString(),
  };

  await redis.hset(REDIS_KEYS.MEMBERS, memberId, JSON.stringify(updated));
  await redis.hdel(REDIS_KEYS.TOKEN_INDEX, member.tokenHash);

  return toPublicMember(updated);
}

export async function rotateMemberToken(
  redis: RedisAdapter,
  memberId: string
): Promise<{ member: PublicMember; token: string } | null> {
  const raw = await redis.hget(REDIS_KEYS.MEMBERS, memberId);
  if (!raw) return null;

  const parsed = MemberRecordSchema.safeParse(JSON.parse(raw));
  if (!parsed.success) return null;

  const member = parsed.data;
  const newToken = generateMemberToken();
  const newHash = hashToken(newToken);

  const updated: MemberRecord = {
    ...member,
    tokenHash: newHash,
    revoked: false,
    revokedAt: undefined,
  };

  await redis.hdel(REDIS_KEYS.TOKEN_INDEX, member.tokenHash);
  await redis.hset(REDIS_KEYS.MEMBERS, memberId, JSON.stringify(updated));
  await redis.hset(REDIS_KEYS.TOKEN_INDEX, newHash, memberId);

  return { member: toPublicMember(updated), token: newToken };
}

