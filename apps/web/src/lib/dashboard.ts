import {
  DashboardLoginRequestSchema,
  HostProgressSchema,
  RestoreVersionRequestSchema,
  SettingsSchema,
  type ApiErrorResponse,
  type DashboardOverviewResponse,
  type HistoryEntry,
  type HostProgress,
  type Lock,
  type MemberRecord,
  type SessionState,
} from "@sharedcraft/shared";
import { authenticateRequest, toPublicMember } from "./auth";
import { getDefaultDeps, type CoordinatorDeps } from "./coordinator";
import { getDriveStatus } from "./drive";
import { LUA_RESTORE_VERSION } from "./lua";
import { rotateMemberToken } from "./members";
import { extractClientIp, rateLimitHeaders } from "./ratelimit";
import { REDIS_KEYS, parseJsonValue } from "./redis";
import { getActiveStorageProvider, getS3StorageConfigFromEnv } from "./s3-storage";
import {
  authenticateTokenString,
  authenticateWebSession,
  buildSessionCookieHeader,
  clearSessionCookieHeader,
  createWebSession,
  destroyWebSession,
} from "./session-auth";
import { getSettings, saveSettings } from "./settings";

function jsonResp<T>(body: T, status = 200, headers?: Record<string, string>): Response {
  return Response.json(body, { status, headers });
}

function errResp(
  status: number,
  error: string,
  code?: string,
  headers?: Record<string, string>
): Response {
  return jsonResp<ApiErrorResponse>({ error, code }, status, headers);
}

/**
 * Authenticates either a web dashboard HttpOnly session cookie OR a desktop Bearer token.
 * Dashboard browser sessions do not require `x-app-version`.
 */
export async function authenticateDashboardOrBearer(
  req: Request,
  deps: CoordinatorDeps,
  options?: { requireAdmin?: boolean }
): Promise<{ ok: true; member: MemberRecord; headers: Record<string, string> } | { ok: false; response: Response }> {
  const ip = extractClientIp(req);
  const ipLimit = await deps.rateLimiter.limit("unauth", ip);
  if (!ipLimit.success) {
    return {
      ok: false,
      response: errResp(429, "Too many requests", "RATE_LIMITED", rateLimitHeaders(ipLimit)),
    };
  }

  let member = await authenticateWebSession(req, deps.redis);
  if (!member) {
    member = await authenticateRequest(req, deps.redis);
  }
  if (!member) {
    return {
      ok: false,
      response: errResp(401, "Unauthorized: sign in with your SharedCraft token", "UNAUTHORIZED"),
    };
  }

  if (options?.requireAdmin && member.role !== "admin") {
    return {
      ok: false,
      response: errResp(403, "Forbidden: admin role required", "FORBIDDEN"),
    };
  }

  const rl = await deps.rateLimiter.limit("status", member.id);
  const headers = rateLimitHeaders(rl);
  if (!rl.success) {
    return { ok: false, response: errResp(429, "Too many requests", "RATE_LIMITED", headers) };
  }

  return { ok: true, member, headers };
}

export async function handleDashboardLogin(
  req: Request,
  deps: CoordinatorDeps = getDefaultDeps()
): Promise<Response> {
  const ip = extractClientIp(req);
  const ipLimit = await deps.rateLimiter.limit("unauth", ip);
  if (!ipLimit.success) {
    return errResp(429, "Too many login attempts", "RATE_LIMITED", rateLimitHeaders(ipLimit));
  }

  const rawBody = await req.json().catch(() => null);
  const parsed = DashboardLoginRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return errResp(400, "Valid member or admin token is required", "VALIDATION_ERROR");
  }

  const member = await authenticateTokenString(parsed.data.token, deps.redis);
  if (!member) {
    return errResp(401, "Invalid or revoked token", "UNAUTHORIZED");
  }

  const sessionId = await createWebSession(deps.redis, member, deps.now);
  return jsonResp(
    { me: toPublicMember(member) },
    200,
    { "Set-Cookie": buildSessionCookieHeader(sessionId) }
  );
}

export async function handleDashboardLogout(
  req: Request,
  deps: CoordinatorDeps = getDefaultDeps()
): Promise<Response> {
  await destroyWebSession(req, deps.redis);
  return jsonResp({ ok: true }, 200, { "Set-Cookie": clearSessionCookieHeader() });
}

export async function handleDashboardOverview(
  req: Request,
  deps: CoordinatorDeps = getDefaultDeps()
): Promise<Response> {
  const auth = await authenticateDashboardOrBearer(req, deps);
  if (!auth.ok) return auth.response;

  const [rawLock, rawHistory, rawSessionState, settings, rawProgress, driveStatus] = await Promise.all([
    deps.redis.get(REDIS_KEYS.LOCK),
    deps.redis.lrange(REDIS_KEYS.HISTORY, 0, 9),
    deps.redis.get(REDIS_KEYS.SESSION_STATE),
    getSettings(deps.redis),
    deps.redis.get(REDIS_KEYS.PROGRESS),
    getDriveStatus(deps.redis),
  ]);

  const history = rawHistory
    .map((r) => parseJsonValue<HistoryEntry>(r))
    .filter((e): e is HistoryEntry => e !== null);

  const storageProvider = deps.s3Store ? deps.s3Store.config.provider : getActiveStorageProvider();
  const storageReady =
    storageProvider === "gdrive"
      ? driveStatus.connected
      : Boolean(deps.s3Store ?? getS3StorageConfigFromEnv(storageProvider));

  const body: DashboardOverviewResponse = {
    me: toPublicMember(auth.member),
    lock: parseJsonValue<Lock>(rawLock),
    latest: history[0] ?? null,
    history,
    sessionState: parseJsonValue<SessionState>(rawSessionState),
    settings,
    progress: parseJsonValue<HostProgress>(rawProgress),
    driveConnected: driveStatus.connected,
    storageProvider,
    storageReady,
    serverTime: deps.now().toISOString(),
  };

  return jsonResp(body, 200, auth.headers);
}

export async function handleGetSettings(
  req: Request,
  deps: CoordinatorDeps = getDefaultDeps()
): Promise<Response> {
  const auth = await authenticateDashboardOrBearer(req, deps);
  if (!auth.ok) return auth.response;

  const settings = await getSettings(deps.redis);
  return jsonResp({ settings }, 200, auth.headers);
}

export async function handleUpdateSettings(
  req: Request,
  deps: CoordinatorDeps = getDefaultDeps()
): Promise<Response> {
  const auth = await authenticateDashboardOrBearer(req, deps, { requireAdmin: true });
  if (!auth.ok) return auth.response;

  const rawBody = await req.json().catch(() => null);
  const parsed = SettingsSchema.safeParse(rawBody);
  if (!parsed.success) {
    return jsonResp(
      { error: "Invalid settings payload", code: "VALIDATION_ERROR", details: parsed.error.flatten() },
      400,
      auth.headers
    );
  }

  const saved = await saveSettings(deps.redis, parsed.data);
  return jsonResp({ settings: saved }, 200, auth.headers);
}

export async function handleReportProgress(
  req: Request,
  deps: CoordinatorDeps = getDefaultDeps()
): Promise<Response> {
  const auth = await authenticateDashboardOrBearer(req, deps);
  if (!auth.ok) return auth.response;

  const rawLock = await deps.redis.get(REDIS_KEYS.LOCK);
  const lock = parseJsonValue<Lock>(rawLock);
  if (!lock || lock.host !== auth.member.id) {
    return errResp(403, "Only the active host can report progress", "NOT_ACTIVE_HOST", auth.headers);
  }

  const rawBody = await req.json().catch(() => null);
  const parsed = HostProgressSchema.safeParse(rawBody);
  if (!parsed.success) {
    return errResp(400, "Invalid progress payload", "VALIDATION_ERROR", auth.headers);
  }

  const progress: HostProgress = {
    ...parsed.data,
    updatedAt: deps.now().toISOString(),
  };
  await deps.redis.set(REDIS_KEYS.PROGRESS, JSON.stringify(progress), { px: 5 * 60 * 1000 });
  return jsonResp({ ok: true, progress }, 200, auth.headers);
}

export async function handleRotateMemberToken(
  req: Request,
  memberId: string,
  deps: CoordinatorDeps = getDefaultDeps()
): Promise<Response> {
  const auth = await authenticateDashboardOrBearer(req, deps, { requireAdmin: true });
  if (!auth.ok) return auth.response;

  const rotated = await rotateMemberToken(deps.redis, memberId);
  if (!rotated) {
    return errResp(404, "Member not found", "NOT_FOUND", auth.headers);
  }
  return jsonResp(rotated, 200, auth.headers);
}

export async function handleRestoreVersion(
  req: Request,
  deps: CoordinatorDeps = getDefaultDeps()
): Promise<Response> {
  const auth = await authenticateDashboardOrBearer(req, deps, { requireAdmin: true });
  if (!auth.ok) return auth.response;

  const rawBody = await req.json().catch(() => null);
  const parsed = RestoreVersionRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return errResp(400, "Valid targetVersion is required", "VALIDATION_ERROR", auth.headers);
  }

  const [ok, payload] = await deps.redis.eval<[number, string]>(
    LUA_RESTORE_VERSION,
    [REDIS_KEYS.LOCK, REDIS_KEYS.HISTORY],
    [parsed.data.targetVersion, auth.member.id, auth.member.minecraftName, deps.now().toISOString()]
  );

  if (ok !== 1) {
    if (payload === "WORLD_LOCKED") {
      return errResp(
        409,
        "Cannot restore while a host holds the lock. End the active session first.",
        "WORLD_LOCKED",
        auth.headers
      );
    }
    return errResp(404, "Target version not found in history", "VERSION_NOT_FOUND", auth.headers);
  }

  const entry = parseJsonValue<HistoryEntry>(payload);
  return jsonResp({ version: entry?.version, entry }, 200, auth.headers);
}
