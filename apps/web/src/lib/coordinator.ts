import crypto from "node:crypto";
import {
  APP_VERSION_HEADER,
  CommitRequestSchema,
  CreateMemberRequestSchema,
  DriveTokenRequestSchema,
  HeartbeatRequestSchema,
  JoinRequestSchema,
  LOCK_TTL_MS,
  MIN_APP_VERSION,
  RedeemTicketRequestSchema,
  ReleaseRequestSchema,
  StorageTransferRequestSchema,
  TICKET_TTL_MS,
  isAppVersionSupported,
  type ApiErrorResponse,
  type CommitResponse,
  type CreateMemberResponse,
  type HeartbeatResponse,
  type HistoryEntry,
  type IssueTicketResponse,
  type JoinResponse,
  type Lock,
  type MemberRecord,
  type RedeemTicketResponse,
  type ReleaseResponse,
  type SessionState,
  type StatusResponse,
  type StorageTransferResponse,
} from "@sharedcraft/shared";
import { authenticateRequest } from "./auth";
import {
  completeAdminDriveOAuth,
  createGoogleDriveProvider,
  getDriveStatus,
  getStoredDriveConfig,
  issueMemberDriveToken,
  mintServerDriveAccessToken,
  pruneOldDriveVersions,
  startAdminDriveOAuth,
  type DriveProvider,
} from "./drive";
import { LUA_COMMIT, LUA_HEARTBEAT, LUA_JOIN, LUA_REDEEM_TICKET, LUA_RELEASE } from "./lua";
import { createMember, listMembers, revokeMember } from "./members";
import {
  extractClientIp,
  getUpstashRateLimiter,
  rateLimitHeaders,
  type RateLimitBucket,
  type RateLimiter,
} from "./ratelimit";
import { REDIS_KEYS, getRedis, parseJsonValue, type RedisAdapter } from "./redis";
import {
  createS3ObjectStore,
  getActiveStorageProvider,
  getS3StorageConfigFromEnv,
  type S3ObjectStore,
} from "./s3-storage";

export interface CoordinatorDeps {
  redis: RedisAdapter;
  rateLimiter: RateLimiter;
  minAppVersion: string;
  lockTtlMs: number;
  now: () => Date;
  driveProvider?: DriveProvider;
  s3Store?: S3ObjectStore | null;
  requireDriveVerification?: boolean;
}

export function getDefaultDeps(): CoordinatorDeps {
  const provider = getActiveStorageProvider();
  const s3Cfg = provider === "r2" || provider === "s3" ? getS3StorageConfigFromEnv(provider) : null;
  return {
    redis: getRedis(),
    rateLimiter: getUpstashRateLimiter(),
    minAppVersion: process.env.MIN_APP_VERSION?.trim() || MIN_APP_VERSION,
    lockTtlMs: LOCK_TTL_MS,
    now: () => new Date(),
    driveProvider: provider === "gdrive" ? createGoogleDriveProvider() : undefined,
    s3Store: s3Cfg ? createS3ObjectStore(s3Cfg) : null,
    requireDriveVerification: true,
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
  options?: { requireAdmin?: boolean; allowWebSession?: boolean }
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

  // 2. Check optional web dashboard session cookie (does not require desktop x-app-version header)
  let member: MemberRecord | null = null;
  if (options?.allowWebSession) {
    const { authenticateWebSession } = await import("./session-auth");
    member = await authenticateWebSession(req, deps.redis);
  }

  if (!member) {
    // Enforce minimum app version with HTTP 426 Upgrade Required for desktop/API clients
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

    // Authenticate Bearer token against hashed member store
    member = await authenticateRequest(req, deps.redis);
  }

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

  const [rawLock, rawLatest, rawSessionState] = await Promise.all([
    deps.redis.get(REDIS_KEYS.LOCK),
    deps.redis.lindex(REDIS_KEYS.HISTORY, 0),
    deps.redis.get(REDIS_KEYS.SESSION_STATE),
  ]);

  const body: StatusResponse = {
    lock: parseJsonValue<Lock>(rawLock),
    latest: parseJsonValue<HistoryEntry>(rawLatest),
    sessionState: parseJsonValue<SessionState>(rawSessionState),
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

  if (won === 1) {
    const activeState: SessionState = {
      mode: "active",
      updatedAt: nowIso,
      lastHostName: guard.member.minecraftName,
    };
    await deps.redis.set(REDIS_KEYS.SESSION_STATE, JSON.stringify(activeState));
  }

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

  const nextState: SessionState = {
    mode: validated.data.reason === "handover" ? "handover" : "ended",
    updatedAt: deps.now().toISOString(),
    lastHostName: guard.member.minecraftName,
  };
  await deps.redis.set(REDIS_KEYS.SESSION_STATE, JSON.stringify(nextState));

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

  // Fast pre-check: ensure caller holds the active lock/epoch BEFORE making outbound Drive API calls
  const rawPreLock = await deps.redis.get(REDIS_KEYS.LOCK);
  const preLock = parseJsonValue<Lock>(rawPreLock);
  if (!preLock || preLock.host !== guard.member.id || preLock.epoch !== epoch) {
    return errorResponse(
      409,
      "Lock lost or stale epoch; cannot commit.",
      { code: "LOCK_LOST" },
      guard.headers
    );
  }

  // Invariant: A version is published only after its upload is verified in cloud storage.
  const shouldVerify = deps.requireDriveVerification ?? false;
  if (shouldVerify && deps.s3Store) {
    const verification = await deps.s3Store.verifyUploadedObject({
      fileId,
      expectedSha256: sha256,
      expectedSize: size,
    });
    if (!verification.ok) {
      return errorResponse(
        422,
        `Upload verification failed: ${verification.reason ?? "object size or SHA-256 mismatch"}`,
        { code: "UPLOAD_VERIFICATION_FAILED" },
        guard.headers
      );
    }
  } else if (shouldVerify && deps.driveProvider) {
    const driveCfg = await getStoredDriveConfig(deps.redis);
    if (!driveCfg) {
      return errorResponse(
        503,
        "Google Drive is not connected; cannot verify uploaded world.",
        { code: "DRIVE_NOT_CONNECTED" },
        guard.headers
      );
    }
    const { accessToken } = await mintServerDriveAccessToken(deps.redis, deps.driveProvider, deps.now);
    const verification = await deps.driveProvider.verifyUploadedFile(accessToken, {
      fileId,
      expectedSha256: sha256,
      expectedSize: size,
    });
    if (!verification.ok) {
      return errorResponse(
        422,
        `Upload verification failed: ${verification.reason ?? "file size or SHA-256 mismatch"}`,
        { code: "UPLOAD_VERIFICATION_FAILED" },
        guard.headers
      );
    }
  }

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

  // Keep the last 5 versions; delete older files permanently ONLY AFTER the new commit succeeds.
  if (deps.s3Store) {
    const allRaw = await deps.redis.lrange(REDIS_KEYS.HISTORY, 0, -1);
    if (allRaw.length > 5) {
      const entries = allRaw
        .map((r) => parseJsonValue<HistoryEntry>(r))
        .filter((e): e is HistoryEntry => e !== null);
      const retainedIds = new Set(entries.slice(0, 5).map((e) => e.fileId));
      const expired = entries.slice(5);
      let allDeleted = true;
      for (const old of expired) {
        if (retainedIds.has(old.fileId)) continue;
        try {
          await deps.s3Store.deleteObjectPermanently(old.fileId);
        } catch {
          allDeleted = false;
        }
      }
      if (allDeleted) {
        await deps.redis.ltrim(REDIS_KEYS.HISTORY, 0, 4);
      }
    }
  } else if (deps.driveProvider) {
    const driveCfg = await getStoredDriveConfig(deps.redis);
    if (driveCfg) {
      await pruneOldDriveVersions(deps.redis, deps.driveProvider).catch(() => {
        // Pruning failure must never invalidate an already-committed version.
      });
    }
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
  const guard = await guardRequest(req, "members", deps, { requireAdmin: true, allowWebSession: true });
  if (!guard.ok) return guard.response;

  const members = await listMembers(deps.redis);
  return jsonResponse({ members }, 200, guard.headers);
}

export async function handleCreateMember(req: Request, deps: CoordinatorDeps = getDefaultDeps()): Promise<Response> {
  const guard = await guardRequest(req, "members", deps, { requireAdmin: true, allowWebSession: true });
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
  const guard = await guardRequest(req, "members", deps, { requireAdmin: true, allowWebSession: true });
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

// --- Phase 2: Google Drive Storage Handlers ---

export async function handleDriveStatus(req: Request, deps: CoordinatorDeps = getDefaultDeps()): Promise<Response> {
  const guard = await guardRequest(req, "drive", deps, { allowWebSession: true });
  if (!guard.ok) return guard.response;

  const status = await getDriveStatus(deps.redis);
  return jsonResponse(status, 200, guard.headers);
}

function deriveOAuthCallbackUri(req: Request): string {
  const url = new URL(req.url);
  const proto =
    req.headers.get("x-forwarded-proto")?.split(",")[0]?.trim() ||
    url.protocol.replace(":", "") ||
    "https";
  const host =
    req.headers.get("x-forwarded-host")?.split(",")[0]?.trim() ||
    req.headers.get("host")?.trim() ||
    url.host;
  return `${proto}://${host}/api/drive/oauth/callback`;
}

export async function handleDriveOAuthStart(
  req: Request,
  deps: CoordinatorDeps = getDefaultDeps()
): Promise<Response> {
  const guard = await guardRequest(req, "drive", deps, { requireAdmin: true, allowWebSession: true });
  if (!guard.ok) return guard.response;

  if (!deps.driveProvider) {
    return errorResponse(503, "Google Drive provider is not configured", { code: "DRIVE_UNAVAILABLE" });
  }

  try {
    const callbackUri = deriveOAuthCallbackUri(req);
    const started = await startAdminDriveOAuth(deps.redis, guard.member, deps.driveProvider, callbackUri);
    return jsonResponse(started, 200, guard.headers);
  } catch (err) {
    const message = err instanceof Error ? err.message : "Failed to initialize Google OAuth";
    return errorResponse(503, message, { code: "DRIVE_CONFIG_ERROR" }, guard.headers);
  }
}

export async function handleDriveOAuthCallback(
  req: Request,
  deps: CoordinatorDeps = getDefaultDeps()
): Promise<Response> {
  const ip = extractClientIp(req);
  const ipLimit = await deps.rateLimiter.limit("unauth", ip);
  if (!ipLimit.success) {
    return errorResponse(
      429,
      "Too many requests. Please retry shortly.",
      { code: "RATE_LIMITED" },
      rateLimitHeaders(ipLimit)
    );
  }

  if (!deps.driveProvider) {
    return errorResponse(503, "Google Drive provider is not configured", { code: "DRIVE_UNAVAILABLE" });
  }

  const url = new URL(req.url);
  const oauthError = url.searchParams.get("error");
  if (oauthError) {
    return errorResponse(400, `Google OAuth denied: ${oauthError}`, { code: "OAUTH_DENIED" });
  }

  const code = url.searchParams.get("code")?.trim();
  const state = url.searchParams.get("state")?.trim();
  if (!code || !state) {
    return errorResponse(400, "Missing code or state query parameters", { code: "VALIDATION_ERROR" });
  }

  try {
    const callbackUri = deriveOAuthCallbackUri(req);
    const status = await completeAdminDriveOAuth(
      deps.redis,
      { code, state, redirectUriOverride: callbackUri },
      deps.driveProvider,
      deps.now
    );
    const wantsJson = req.headers.get("accept")?.includes("application/json");
    if (wantsJson) {
      return jsonResponse(status, 200);
    }
    const safeFolderId = String(status.folderId ?? "").replace(/[&<>"']/g, (ch) => {
      switch (ch) {
        case "&": return "&amp;";
        case "<": return "&lt;";
        case ">": return "&gt;";
        case '"': return "&quot;";
        default: return "&#39;";
      }
    });
    return new Response(
      `<!doctype html><html><body style="font-family:system-ui;background:#0b1116;color:#e6edf3;padding:2rem;">
        <h1>SharedCraft Google Drive Connected</h1>
        <p>World folder ID: <code>${safeFolderId}</code></p>
        <p>The refresh token is stored securely on the server only. You may close this window.</p>
      </body></html>`,
      {
        status: 200,
        headers: {
          "content-type": "text/html; charset=utf-8",
          "x-content-type-options": "nosniff",
          "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
        },
      }
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : "OAuth callback failed";
    return errorResponse(400, message, { code: "OAUTH_CALLBACK_FAILED" });
  }
}

export async function handleDriveToken(req: Request, deps: CoordinatorDeps = getDefaultDeps()): Promise<Response> {
  const guard = await guardRequest(req, "drive", deps);
  if (!guard.ok) return guard.response;

  const parsedBody = await parseJsonBody(req);
  if (!parsedBody.ok) return parsedBody.response;

  const validated = DriveTokenRequestSchema.safeParse(parsedBody.data);
  if (!validated.success) {
    return errorResponse(
      400,
      "Invalid Drive token request body",
      { code: "VALIDATION_ERROR", details: validated.error.flatten() },
      guard.headers
    );
  }

  if (!deps.driveProvider) {
    return errorResponse(503, "Google Drive provider is not configured", { code: "DRIVE_UNAVAILABLE" });
  }

  try {
    const issued = await issueMemberDriveToken(
      deps.redis,
      guard.member,
      validated.data,
      deps.driveProvider,
      deps.now
    );
    if (!issued.ok) {
      return errorResponse(issued.status, issued.error, { code: issued.code }, guard.headers);
    }
    return jsonResponse(issued.data, 200, guard.headers);
  } catch (err) {
    const message = err instanceof Error ? err.message : "Failed to mint Google Drive token";
    return errorResponse(502, message, { code: "DRIVE_TOKEN_ERROR" }, guard.headers);
  }
}

// --- Phase 4: Single-Use Join Ticket Handlers ---

export async function handleIssueTicket(
  req: Request,
  deps: CoordinatorDeps = getDefaultDeps()
): Promise<Response> {
  const guard = await guardRequest(req, "ticket", deps);
  if (!guard.ok) return guard.response;

  const rawLock = await deps.redis.get(REDIS_KEYS.LOCK);
  const lock = parseJsonValue<Lock>(rawLock);
  if (!lock) {
    return errorResponse(
      409,
      "No active host session is running right now.",
      { code: "NO_ACTIVE_HOST" },
      guard.headers
    );
  }

  const ticket = `tkt_${crypto.randomBytes(24).toString("base64url")}`;
  const expiresAt = new Date(deps.now().getTime() + TICKET_TTL_MS).toISOString();

  await deps.redis.set(
    `${REDIS_KEYS.TICKET_PREFIX}${ticket}`,
    JSON.stringify({
      memberId: guard.member.id,
      minecraftName: guard.member.minecraftName,
      epoch: lock.epoch,
      issuedAt: deps.now().toISOString(),
    }),
    { px: TICKET_TTL_MS }
  );

  const body: IssueTicketResponse = {
    ticket,
    epoch: lock.epoch,
    expiresAt,
    hostAddress: lock.address,
    hostId: lock.host,
  };
  return jsonResponse(body, 200, guard.headers);
}

export async function handleRedeemTicket(
  req: Request,
  deps: CoordinatorDeps = getDefaultDeps()
): Promise<Response> {
  const guard = await guardRequest(req, "ticket", deps);
  if (!guard.ok) return guard.response;

  const parsedBody = await parseJsonBody(req);
  if (!parsedBody.ok) return parsedBody.response;

  const validated = RedeemTicketRequestSchema.safeParse(parsedBody.data);
  if (!validated.success) {
    return errorResponse(
      400,
      "Invalid ticket redemption payload",
      { code: "VALIDATION_ERROR", details: validated.error.flatten() },
      guard.headers
    );
  }

  const { ticket, epoch } = validated.data;
  const [ok, payload] = await deps.redis.eval<[number, string]>(
    LUA_REDEEM_TICKET,
    [REDIS_KEYS.LOCK, `${REDIS_KEYS.TICKET_PREFIX}${ticket}`],
    [guard.member.id, epoch]
  );

  if (ok !== 1) {
    if (payload === "LOCK_LOST") {
      return errorResponse(
        403,
        "Only the active host with the current epoch can redeem tickets.",
        { code: "LOCK_LOST" },
        guard.headers
      );
    }
    return errorResponse(
      401,
      "Join ticket is invalid, expired, already used, or bound to a different epoch.",
      { code: "INVALID_TICKET" },
      guard.headers
    );
  }

  const ticketData = parseJsonValue<{
    memberId: string;
    minecraftName: string;
    epoch: number;
  }>(payload);

  if (!ticketData) {
    return errorResponse(401, "Corrupted ticket payload", { code: "INVALID_TICKET" }, guard.headers);
  }

  const body: RedeemTicketResponse = {
    ok: true,
    memberId: ticketData.memberId,
    minecraftName: ticketData.minecraftName,
    epoch: ticketData.epoch,
  };
  return jsonResponse(body, 200, guard.headers);
}

// --- Multi-Provider Storage Transfer Handler (Google Drive, Cloudflare R2, S3-Compatible) ---

function sanitizeObjectFileName(raw?: string): string {
  const base = (raw ?? "world.zip").replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 96);
  return base.endsWith(".zip") ? base : `${base}.zip`;
}

export async function handleStorageTransfer(
  req: Request,
  deps: CoordinatorDeps = getDefaultDeps()
): Promise<Response> {
  const guard = await guardRequest(req, "drive", deps);
  if (!guard.ok) return guard.response;

  const parsedBody = await parseJsonBody(req);
  if (!parsedBody.ok) return parsedBody.response;

  const validated = StorageTransferRequestSchema.safeParse(parsedBody.data);
  if (!validated.success) {
    return errorResponse(
      400,
      "Invalid storage transfer request body",
      { code: "VALIDATION_ERROR", details: validated.error.flatten() },
      guard.headers
    );
  }

  const { purpose, epoch, fileId, fileName } = validated.data;

  // Upload authorization: ONLY the active host holding the matching epoch may upload.
  if (purpose === "upload") {
    const rawLock = await deps.redis.get(REDIS_KEYS.LOCK);
    const lock = parseJsonValue<Lock>(rawLock);
    if (!lock || lock.host !== guard.member.id || lock.epoch !== epoch) {
      return errorResponse(
        403,
        "Only the active host with the matching epoch may upload a world.",
        { code: "NOT_ACTIVE_HOST" },
        guard.headers
      );
    }
  }

  // S3 / Cloudflare R2 presigned URL mode
  if (deps.s3Store) {
    const expiresInSec = 1800; // 30 min for large world uploads/downloads
    const expiresAt = new Date(deps.now().getTime() + expiresInSec * 1000).toISOString();

    if (purpose === "upload") {
      const safeName = sanitizeObjectFileName(fileName);
      const nonce = crypto.randomBytes(8).toString("hex");
      const objectKey = `worlds/${deps.now().getTime()}-${nonce}-${safeName}`;
      const presignedUrl = deps.s3Store.presignUpload(objectKey, expiresInSec);
      const body: StorageTransferResponse = {
        provider: deps.s3Store.config.provider,
        purpose: "upload",
        method: "PUT",
        presignedUrl,
        fileId: objectKey,
        expiresAt,
        requiredHeaders: {
          "content-type": "application/zip",
        },
      };
      return jsonResponse(body, 200, guard.headers);
    }

    // purpose === "download"
    const targetKey = fileId!;
    if (targetKey.includes("..") || targetKey.startsWith("/")) {
      return errorResponse(400, "Invalid object key", { code: "VALIDATION_ERROR" }, guard.headers);
    }
    const presignedUrl = deps.s3Store.presignDownload(targetKey, expiresInSec);
    const body: StorageTransferResponse = {
      provider: deps.s3Store.config.provider,
      purpose: "download",
      method: "GET",
      presignedUrl,
      fileId: targetKey,
      expiresAt,
    };
    return jsonResponse(body, 200, guard.headers);
  }

  // Google Drive OAuth short-lived token mode
  if (deps.driveProvider) {
    try {
      const issued = await issueMemberDriveToken(
        deps.redis,
        guard.member,
        { purpose, epoch },
        deps.driveProvider,
        deps.now
      );
      if (!issued.ok) {
        return errorResponse(issued.status, issued.error, { code: issued.code }, guard.headers);
      }
      const body: StorageTransferResponse = {
        provider: "gdrive",
        purpose: issued.data.purpose,
        accessToken: issued.data.accessToken,
        expiresAt: issued.data.expiresAt,
        folderId: issued.data.folderId,
      };
      return jsonResponse(body, 200, guard.headers);
    } catch (err) {
      const message = err instanceof Error ? err.message : "Failed to mint Google Drive token";
      return errorResponse(502, message, { code: "DRIVE_TOKEN_ERROR" }, guard.headers);
    }
  }

  return errorResponse(
    503,
    "No world storage provider is configured. Configure Google Drive, Cloudflare R2, or S3-compatible storage.",
    { code: "STORAGE_UNAVAILABLE" },
    guard.headers
  );
}



