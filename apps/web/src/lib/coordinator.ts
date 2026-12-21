import {
  APP_VERSION_HEADER,
  CommitRequestSchema,
  CreateMemberRequestSchema,
  HeartbeatRequestSchema,
  JoinRequestSchema,
  LOCK_TTL_MS,
  MIN_APP_VERSION,
  ReleaseRequestSchema,
  isAppVersionSupported,
  type ApiErrorResponse,
  type CommitResponse,
  type CreateMemberResponse,
  type HeartbeatResponse,
  type HistoryEntry,
  type JoinResponse,
  type Lock,
  type MemberRecord,
  type ReleaseResponse,
  type StatusResponse,
} from "@sharedcraft/shared";
import { authenticateRequest } from "./auth";
import { LUA_COMMIT, LUA_HEARTBEAT, LUA_JOIN, LUA_RELEASE } from "./lua";
import { createMember, listMembers, revokeMember } from "./members";
import {
  extractClientIp,
  getUpstashRateLimiter,
  rateLimitHeaders,
  type RateLimitBucket,
  type RateLimiter,
} from "./ratelimit";
import { REDIS_KEYS, getRedis, parseJsonValue, type RedisAdapter } from "./redis";

export interface CoordinatorDeps {
  redis: RedisAdapter;
  rateLimiter: RateLimiter;
  minAppVersion: string;
  lockTtlMs: number;
  now: () => Date;
}

export function getDefaultDeps(): CoordinatorDeps {
  return {
    redis: getRedis(),
    rateLimiter: getUpstashRateLimiter(),
    minAppVersion: process.env.MIN_APP_VERSION?.trim() || MIN_APP_VERSION,
    lockTtlMs: LOCK_TTL_MS,
    now: () => new Date(),
  };
}

function jsonResponse<T>(body: T, status = 200, headers?: Record<string, string>): Response {
  return Response.json(body, { status, headers });
}

function errorResponse(
  status: number,
  error: string,
  extra?: Omit<ApiErrorResponse, "error">,
  headers?: Record<string, string>
): Response {
  return jsonResponse<ApiErrorResponse>({ error, ...extra }, status, headers);
}

async function parseJsonBody(req: Request): Promise<{ ok: true; data: unknown } | { ok: false; response: Response }> {
  try {
    const data = await req.json();
    return { ok: true, data };
  } catch {
    return {
      ok: false,
      response: errorResponse(400, "Invalid JSON request body", { code: "INVALID_JSON" }),
    };
  }
}

interface GuardSuccess {
  ok: true;
  member: MemberRecord;
  headers: Record<string, string>;
}

interface GuardFailure {
  ok: false;
  response: Response;
}

async function guardRequest(
  req: Request,
  bucket: RateLimitBucket,
  deps: CoordinatorDeps,
  options?: { requireAdmin?: boolean }
): Promise<GuardSuccess | GuardFailure> {
  // 1. Pre-auth IP rate limit
  const ip = extractClientIp(req);
  const ipLimit = await deps.rateLimiter.limit("unauth", ip);
  if (!ipLimit.success) {
    return {
      ok: false,
      response: errorResponse(
        429,
        "Too many requests. Please slow down and try again.",
        { code: "RATE_LIMITED" },
        rateLimitHeaders(ipLimit)
      ),
    };
  }

  // 2. Enforce minimum app version with HTTP 426 Upgrade Required
  const clientVersion = req.headers.get(APP_VERSION_HEADER);
  if (!isAppVersionSupported(clientVersion, deps.minAppVersion)) {
    return {
      ok: false,
      response: errorResponse(
        426,
        `Your SharedCraft app version (${clientVersion ?? "missing"}) is outdated. Please update to version ${deps.minAppVersion} or newer.`,
        { code: "APP_VERSION_OUTDATED", minVersion: deps.minAppVersion }
      ),
    };
  }

  // 3. Authenticate Bearer token against hashed member store
  const member = await authenticateRequest(req, deps.redis);
  if (!member) {
    return {
      ok: false,
      response: errorResponse(401, "Unauthorized: invalid or revoked token", {
        code: "UNAUTHORIZED",
      }),
    };
  }

  if (options?.requireAdmin && member.role !== "admin") {
    return {
      ok: false,
      response: errorResponse(403, "Forbidden: admin role required", {
        code: "FORBIDDEN",
      }),
    };
  }

  // 4. Per-member endpoint rate limit
  const memberLimit = await deps.rateLimiter.limit(bucket, member.id);
  const headers = rateLimitHeaders(memberLimit);
  if (!memberLimit.success) {
    return {
      ok: false,
      response: errorResponse(
        429,
        "Too many requests for this endpoint. Please retry shortly.",
        { code: "RATE_LIMITED" },
        headers
      ),
    };
  }

  return { ok: true, member, headers };
}

export async function handleStatus(req: Request, deps: CoordinatorDeps = getDefaultDeps()): Promise<Response> {
  const guard = await guardRequest(req, "status", deps);
  if (!guard.ok) return guard.response;

  const [rawLock, rawLatest] = await Promise.all([
    deps.redis.get(REDIS_KEYS.LOCK),
    deps.redis.lindex(REDIS_KEYS.HISTORY, 0),
  ]);

  const body: StatusResponse = {
    lock: parseJsonValue<Lock>(rawLock),
    latest: parseJsonValue<HistoryEntry>(rawLatest),
    serverTime: deps.now().toISOString(),
  };

  return jsonResponse(body, 200, guard.headers);
}

export async function handleJoin(req: Request, deps: CoordinatorDeps = getDefaultDeps()): Promise<Response> {
  const guard = await guardRequest(req, "join", deps);
  if (!guard.ok) return guard.response;

  const parsedBody = await parseJsonBody(req);
  if (!parsedBody.ok) return parsedBody.response;

  const validated = JoinRequestSchema.safeParse(parsedBody.data);
  if (!validated.success) {
    return errorResponse(
      400,
      "Invalid join request body",
      { code: "VALIDATION_ERROR", details: validated.error.flatten() },
      guard.headers
    );
  }

  // Members with canHost=false never acquire the host lock; they always join as guest.
  if (!guard.member.canHost) {
    const [rawLock, rawLatest] = await Promise.all([
      deps.redis.get(REDIS_KEYS.LOCK),
      deps.redis.lindex(REDIS_KEYS.HISTORY, 0),
    ]);
    const body: JoinResponse = {
      role: "guest",
      lock: parseJsonValue<Lock>(rawLock),
      latest: parseJsonValue<HistoryEntry>(rawLatest),
    };
    return jsonResponse(body, 200, guard.headers);
  }

  if (!validated.data.address) {
    return errorResponse(
      400,
      "Host address is required when joining as a host-capable member",
      { code: "ADDRESS_REQUIRED" },
      guard.headers
    );
  }

  const nowIso = deps.now().toISOString();
  const [won, rawLock] = await deps.redis.eval<[number, unknown]>(
    LUA_JOIN,
    [REDIS_KEYS.LOCK, REDIS_KEYS.EPOCH],
    [guard.member.id, guard.member.minecraftName, validated.data.address, deps.lockTtlMs, nowIso]
  );

  const lock = parseJsonValue<Lock>(rawLock);
  const rawLatest = await deps.redis.lindex(REDIS_KEYS.HISTORY, 0);
  const latest = parseJsonValue<HistoryEntry>(rawLatest);

  const body: JoinResponse = {
    role: won === 1 ? "host" : "guest",
    lock,
    latest,
  };

  return jsonResponse(body, 200, guard.headers);
}

export async function handleHeartbeat(req: Request, deps: CoordinatorDeps = getDefaultDeps()): Promise<Response> {
  const guard = await guardRequest(req, "heartbeat", deps);
  if (!guard.ok) return guard.response;

  const parsedBody = await parseJsonBody(req);
  if (!parsedBody.ok) return parsedBody.response;

  const validated = HeartbeatRequestSchema.safeParse(parsedBody.data);
  if (!validated.success) {
    return errorResponse(
      400,
      "Invalid heartbeat request body",
      { code: "VALIDATION_ERROR", details: validated.error.flatten() },
      guard.headers
    );
  }

  const ok = await deps.redis.eval<number>(
    LUA_HEARTBEAT,
    [REDIS_KEYS.LOCK],
    [guard.member.id, validated.data.epoch, deps.lockTtlMs, deps.now().toISOString()]
  );

  if (ok !== 1) {
    return errorResponse(
      409,
      "Lock lost or stale epoch; stop the server immediately.",
      { code: "LOCK_LOST" },
      guard.headers
    );
  }

  const body: HeartbeatResponse = {
    ok: true,
    epoch: validated.data.epoch,
    ttlMs: deps.lockTtlMs,
  };
  return jsonResponse(body, 200, guard.headers);
}

export async function handleRelease(req: Request, deps: CoordinatorDeps = getDefaultDeps()): Promise<Response> {
  const guard = await guardRequest(req, "release", deps);
  if (!guard.ok) return guard.response;

  const parsedBody = await parseJsonBody(req);
  if (!parsedBody.ok) return parsedBody.response;

  const validated = ReleaseRequestSchema.safeParse(parsedBody.data);
  if (!validated.success) {
    return errorResponse(
      400,
      "Invalid release request body",
      { code: "VALIDATION_ERROR", details: validated.error.flatten() },
      guard.headers
    );
  }

  const ok = await deps.redis.eval<number>(
    LUA_RELEASE,
    [REDIS_KEYS.LOCK],
    [guard.member.id, validated.data.epoch]
  );

  if (ok !== 1) {
    return errorResponse(
      409,
      "Lock lost or stale epoch.",
      { code: "LOCK_LOST" },
      guard.headers
    );
  }

  const body: ReleaseResponse = { ok: true };
  return jsonResponse(body, 200, guard.headers);
}

export async function handleCommit(req: Request, deps: CoordinatorDeps = getDefaultDeps()): Promise<Response> {
  const guard = await guardRequest(req, "commit", deps);
  if (!guard.ok) return guard.response;

  const parsedBody = await parseJsonBody(req);
  if (!parsedBody.ok) return parsedBody.response;

  const validated = CommitRequestSchema.safeParse(parsedBody.data);
  if (!validated.success) {
    return errorResponse(
      400,
      "Invalid commit request body",
      { code: "VALIDATION_ERROR", details: validated.error.flatten() },
      guard.headers
    );
  }

  const { epoch, parent, fileId, sha256, size } = validated.data;
  const time = deps.now().toISOString();
  const entryPayload = {
    fileId,
    sha256,
    size,
    host: guard.member.id,
    hostName: guard.member.minecraftName,
    time,
  };

  const result = await deps.redis.eval<number>(
    LUA_COMMIT,
    [REDIS_KEYS.LOCK, REDIS_KEYS.HISTORY],
    [guard.member.id, epoch, parent, JSON.stringify(entryPayload)]
  );

  if (result === -1) {
    return errorResponse(
      409,
      "Lock lost or stale epoch; cannot commit.",
      { code: "LOCK_LOST" },
      guard.headers
    );
  }

  if (result === -2) {
    return errorResponse(
      409,
      "Parent version does not match latest version.",
      { code: "PARENT_MISMATCH" },
      guard.headers
    );
  }

  const entry: HistoryEntry = {
    version: result,
    ...entryPayload,
  };

  const body: CommitResponse = {
    version: result,
    entry,
  };
  return jsonResponse(body, 200, guard.headers);
}

export async function handleListMembers(req: Request, deps: CoordinatorDeps = getDefaultDeps()): Promise<Response> {
  const guard = await guardRequest(req, "members", deps, { requireAdmin: true });
  if (!guard.ok) return guard.response;

  const members = await listMembers(deps.redis);
  return jsonResponse({ members }, 200, guard.headers);
}

export async function handleCreateMember(req: Request, deps: CoordinatorDeps = getDefaultDeps()): Promise<Response> {
  const guard = await guardRequest(req, "members", deps, { requireAdmin: true });
  if (!guard.ok) return guard.response;

  const parsedBody = await parseJsonBody(req);
  if (!parsedBody.ok) return parsedBody.response;

  const validated = CreateMemberRequestSchema.safeParse(parsedBody.data);
  if (!validated.success) {
    return errorResponse(
      400,
      "Invalid member creation payload",
      { code: "VALIDATION_ERROR", details: validated.error.flatten() },
      guard.headers
    );
  }

  const created: CreateMemberResponse = await createMember(deps.redis, validated.data, {
    now: deps.now,
  });
  return jsonResponse(created, 201, guard.headers);
}

export async function handleRevokeMember(
  req: Request,
  memberId: string,
  deps: CoordinatorDeps = getDefaultDeps()
): Promise<Response> {
  const guard = await guardRequest(req, "members", deps, { requireAdmin: true });
  if (!guard.ok) return guard.response;

  if (!memberId || memberId.trim().length === 0) {
    return errorResponse(400, "Member ID required", { code: "VALIDATION_ERROR" }, guard.headers);
  }

  const revoked = await revokeMember(deps.redis, memberId, deps.now);
  if (!revoked) {
    return errorResponse(404, "Member not found", { code: "NOT_FOUND" }, guard.headers);
  }

  return jsonResponse({ member: revoked }, 200, guard.headers);
}
