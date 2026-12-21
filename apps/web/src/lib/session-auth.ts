import crypto from "node:crypto";
import { MemberRecordSchema, type MemberRecord } from "@sharedcraft/shared";
import { ensureBootstrapAdmin, hashToken, verifyTokenHash } from "./auth";
import { REDIS_KEYS, parseJsonValue, type RedisAdapter } from "./redis";

export const SESSION_COOKIE_NAME = "sharedcraft_session";
export const WEB_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

interface StoredWebSession {
  memberId: string;
  createdAt: string;
}

export function extractSessionCookie(req: Request): string | null {
  const cookieHeader = req.headers.get("cookie");
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(";")) {
    const trimmed = part.trim();
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const name = trimmed.slice(0, eq).trim();
    if (name === SESSION_COOKIE_NAME) {
      return decodeURIComponent(trimmed.slice(eq + 1).trim());
    }
  }
  return null;
}

export function buildSessionCookieHeader(sessionId: string): string {
  const maxAgeSec = Math.floor(WEB_SESSION_TTL_MS / 1000);
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(sessionId)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${maxAgeSec}`,
  ];
  if (process.env.NODE_ENV === "production") {
    parts.push("Secure");
  }
  return parts.join("; ");
}

export function clearSessionCookieHeader(): string {
  const parts = [
    `${SESSION_COOKIE_NAME}=`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    "Max-Age=0",
  ];
  if (process.env.NODE_ENV === "production") {
    parts.push("Secure");
  }
  return parts.join("; ");
}

export async function authenticateTokenString(
  token: string,
  redis: RedisAdapter
): Promise<MemberRecord | null> {
  await ensureBootstrapAdmin(redis);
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

export async function createWebSession(
  redis: RedisAdapter,
  member: MemberRecord,
  now: () => Date = () => new Date()
): Promise<string> {
  const sessionId = `ws_${crypto.randomBytes(32).toString("base64url")}`;
  const sessionHash = hashToken(sessionId);
  const record: StoredWebSession = {
    memberId: member.id,
    createdAt: now().toISOString(),
  };
  await redis.set(
    `${REDIS_KEYS.WEB_SESSION_PREFIX}${sessionHash}`,
    JSON.stringify(record),
    { px: WEB_SESSION_TTL_MS }
  );
  return sessionId;
}

export async function authenticateWebSession(
  req: Request,
  redis: RedisAdapter
): Promise<MemberRecord | null> {
  await ensureBootstrapAdmin(redis);
  const sessionId = extractSessionCookie(req);
  if (!sessionId) return null;

  // CSRF defense-in-depth: on state-changing requests using cookies, verify Origin matches request origin if present
  const method = req.method.toUpperCase();
  if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
    const origin = req.headers.get("origin");
    if (origin) {
      try {
        const reqOrigin = new URL(req.url).origin;
        if (origin !== reqOrigin) {
          return null;
        }
      } catch {
        return null;
      }
    }
  }

  const sessionHash = hashToken(sessionId);
  const rawSess = await redis.get(`${REDIS_KEYS.WEB_SESSION_PREFIX}${sessionHash}`);
  const sess = parseJsonValue<StoredWebSession>(rawSess);
  if (!sess?.memberId) return null;

  const rawMember = await redis.hget(REDIS_KEYS.MEMBERS, sess.memberId);
  if (!rawMember) return null;

  const parsed = MemberRecordSchema.safeParse(JSON.parse(rawMember));
  if (!parsed.success || parsed.data.revoked) return null;
  return parsed.data;
}

export async function destroyWebSession(req: Request, redis: RedisAdapter): Promise<void> {
  const sessionId = extractSessionCookie(req);
  if (!sessionId) return;
  const sessionHash = hashToken(sessionId);
  await redis.del(`${REDIS_KEYS.WEB_SESSION_PREFIX}${sessionHash}`);
}
