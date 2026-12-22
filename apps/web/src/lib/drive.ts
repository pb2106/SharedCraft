import crypto from "node:crypto";
import {
  MAX_RETAINED_VERSIONS,
  type DriveOAuthStartResponse,
  type DriveStatusResponse,
  type DriveTokenPurpose,
  type DriveTokenResponse,
  type HistoryEntry,
  type Lock,
  type MemberRecord,
} from "@sharedcraft/shared";
import { REDIS_KEYS, parseJsonValue, type RedisAdapter } from "./redis";

export const GOOGLE_DRIVE_SCOPE = "https://www.googleapis.com/auth/drive.file";
export const OAUTH_STATE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const GOOGLE_DRIVE_API_URL = "https://www.googleapis.com/drive/v3";

export interface StoredDriveConfig {
  refreshToken: string; // encrypted if DRIVE_TOKEN_ENCRYPTION_KEY is set
  encrypted: boolean;
  folderId: string;
  connectedAt: string;
  connectedBy: string;
}

export interface DriveVerificationInput {
  fileId: string;
  expectedSha256: string;
  expectedSize: number;
}

export interface DriveVerificationResult {
  ok: boolean;
  reason?: string;
}

export interface DriveProvider {
  buildAuthUrl(state: string, redirectUriOverride?: string): string;
  exchangeAuthCode(
    code: string,
    redirectUriOverride?: string
  ): Promise<{ accessToken: string; refreshToken: string; expiresIn: number }>;
  refreshAccessToken(refreshToken: string): Promise<{ accessToken: string; expiresIn: number }>;
  ensureWorldFolder(accessToken: string): Promise<string>;
  verifyUploadedFile(accessToken: string, input: DriveVerificationInput): Promise<DriveVerificationResult>;
  deleteFilePermanently(accessToken: string, fileId: string): Promise<void>;
}

export interface GoogleOAuthEnv {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

function getEncryptionKey(): Buffer | null {
  const raw = process.env.DRIVE_TOKEN_ENCRYPTION_KEY?.trim();
  if (!raw) return null;
  // Support 64-char hex or base64 encoding of 32 bytes
  if (/^[a-fA-F0-9]{64}$/.test(raw)) {
    return Buffer.from(raw, "hex");
  }
  const buf = Buffer.from(raw, "base64");
  if (buf.length === 32) return buf;
  throw new Error("DRIVE_TOKEN_ENCRYPTION_KEY must be a 32-byte key (64 hex chars or 32-byte base64)");
}

export function encryptSecret(plaintext: string): { value: string; encrypted: boolean } {
  const key = getEncryptionKey();
  if (!key) return { value: plaintext, encrypted: false };
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    value: `${iv.toString("base64")}.${tag.toString("base64")}.${ciphertext.toString("base64")}`,
    encrypted: true,
  };
}

export function decryptSecret(stored: string, encrypted: boolean): string {
  if (!encrypted) return stored;
  const key = getEncryptionKey();
  if (!key) {
    throw new Error("DRIVE_TOKEN_ENCRYPTION_KEY is required to decrypt stored Drive refresh token");
  }
  const parts = stored.split(".");
  if (parts.length !== 3) {
    throw new Error("Corrupted encrypted Drive refresh token");
  }
  const [ivB64, tagB64, dataB64] = parts as [string, string, string];
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(ivB64, "base64"));
  decipher.setAuthTag(Buffer.from(tagB64, "base64"));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(dataB64, "base64")),
    decipher.final(),
  ]);
  return decrypted.toString("utf8");
}

function resolveDefaultRedirectUri(redirectUriOverride?: string): string | undefined {
  const explicit = process.env.GOOGLE_REDIRECT_URI?.trim();
  if (explicit) return explicit;
  if (redirectUriOverride?.trim()) return redirectUriOverride.trim();
  const vercelHost =
    process.env.VERCEL_PROJECT_PRODUCTION_URL?.trim() || process.env.VERCEL_URL?.trim();
  if (vercelHost) {
    const cleanHost = vercelHost.replace(/^https?:\/\//, "").replace(/\/+$/, "");
    return `https://${cleanHost}/api/drive/oauth/callback`;
  }
  return undefined;
}

export function getGoogleOAuthEnv(redirectUriOverride?: string): GoogleOAuthEnv {
  const clientId = process.env.GOOGLE_CLIENT_ID?.trim();
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET?.trim();
  const redirectUri = resolveDefaultRedirectUri(redirectUriOverride);
  if (!clientId || !clientSecret || !redirectUri) {
    throw new Error(
      "Google Drive OAuth is not configured. Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in your environment variables."
    );
  }
  return { clientId, clientSecret, redirectUri };
}

export function createGoogleDriveProvider(
  envProvider: (redirectUriOverride?: string) => GoogleOAuthEnv = getGoogleOAuthEnv,
  fetchImpl: typeof fetch = fetch
): DriveProvider {
  return {
    buildAuthUrl(state: string, redirectUriOverride?: string): string {
      const { clientId, redirectUri } = envProvider(redirectUriOverride);
      const params = new URLSearchParams({
        client_id: clientId,
        redirect_uri: redirectUri,
        response_type: "code",
        scope: GOOGLE_DRIVE_SCOPE,
        access_type: "offline",
        prompt: "consent",
        include_granted_scopes: "true",
        state,
      });
      return `${GOOGLE_AUTH_URL}?${params.toString()}`;
    },

    async exchangeAuthCode(code: string, redirectUriOverride?: string) {
      const { clientId, clientSecret, redirectUri } = envProvider(redirectUriOverride);
      const body = new URLSearchParams({
        code,
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: redirectUri,
        grant_type: "authorization_code",
      });
      const res = await fetchImpl(GOOGLE_TOKEN_URL, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: body.toString(),
      });
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(`Google OAuth token exchange failed (${res.status}): ${text.slice(0, 200)}`);
      }
      const data = (await res.json()) as {
        access_token?: string;
        refresh_token?: string;
        expires_in?: number;
      };
      if (!data.access_token || !data.refresh_token) {
        throw new Error(
          "Google OAuth did not return a refresh_token. Ensure prompt=consent and access_type=offline."
        );
      }
      return {
        accessToken: data.access_token,
        refreshToken: data.refresh_token,
        expiresIn: Number(data.expires_in ?? 3600),
      };
    },

    async refreshAccessToken(refreshToken: string) {
      const { clientId, clientSecret } = envProvider();
      const body = new URLSearchParams({
        refresh_token: refreshToken,
        client_id: clientId,
        client_secret: clientSecret,
        grant_type: "refresh_token",
      });
      const res = await fetchImpl(GOOGLE_TOKEN_URL, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: body.toString(),
      });
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(`Google OAuth refresh failed (${res.status}): ${text.slice(0, 200)}`);
      }
      const data = (await res.json()) as { access_token?: string; expires_in?: number };
      if (!data.access_token) {
        throw new Error("Google OAuth refresh response missing access_token");
      }
      return {
        accessToken: data.access_token,
        expiresIn: Number(data.expires_in ?? 3600),
      };
    },

    async ensureWorldFolder(accessToken: string): Promise<string> {
      const query = encodeURIComponent(
        "name = 'SharedCraft Worlds' and mimeType = 'application/vnd.google-apps.folder' and trashed = false"
      );
      const listRes = await fetchImpl(
        `${GOOGLE_DRIVE_API_URL}/files?q=${query}&fields=files(id,name)&pageSize=1`,
        {
          headers: { authorization: `Bearer ${accessToken}` },
        }
      );
      if (listRes.ok) {
        const listData = (await listRes.json()) as { files?: Array<{ id?: string }> };
        const existingId = listData.files?.[0]?.id;
        if (existingId) return existingId;
      }

      const createRes = await fetchImpl(`${GOOGLE_DRIVE_API_URL}/files?fields=id`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${accessToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          name: "SharedCraft Worlds",
          mimeType: "application/vnd.google-apps.folder",
        }),
      });
      if (!createRes.ok) {
        const text = await createRes.text().catch(() => "");
        throw new Error(`Failed to create Drive folder (${createRes.status}): ${text.slice(0, 200)}`);
      }
      const created = (await createRes.json()) as { id?: string };
      if (!created.id) {
        throw new Error("Drive folder creation response missing id");
      }
      return created.id;
    },

    async verifyUploadedFile(
      accessToken: string,
      input: DriveVerificationInput
    ): Promise<DriveVerificationResult> {
      const url = `${GOOGLE_DRIVE_API_URL}/files/${encodeURIComponent(input.fileId)}?fields=id,size,sha256Checksum,trashed`;
      const res = await fetchImpl(url, {
        headers: { authorization: `Bearer ${accessToken}` },
      });
      if (res.status === 404) {
        return { ok: false, reason: "Uploaded file not found in Google Drive" };
      }
      if (!res.ok) {
        return { ok: false, reason: `Google Drive metadata check failed (${res.status})` };
      }
      const meta = (await res.json()) as {
        id?: string;
        size?: string;
        sha256Checksum?: string;
        trashed?: boolean;
      };
      if (meta.trashed) {
        return { ok: false, reason: "Uploaded file is trashed" };
      }
      const actualSize = Number(meta.size);
      if (!Number.isFinite(actualSize) || actualSize !== input.expectedSize) {
        return {
          ok: false,
          reason: `Size mismatch: expected ${input.expectedSize}, Drive has ${meta.size ?? "missing"}`,
        };
      }
      const actualHash = meta.sha256Checksum?.toLowerCase();
      if (!actualHash || actualHash !== input.expectedSha256.toLowerCase()) {
        return {
          ok: false,
          reason: `SHA-256 mismatch: expected ${input.expectedSha256}, Drive has ${actualHash ?? "missing"}`,
        };
      }
      return { ok: true };
    },

    async deleteFilePermanently(accessToken: string, fileId: string): Promise<void> {
      const res = await fetchImpl(`${GOOGLE_DRIVE_API_URL}/files/${encodeURIComponent(fileId)}`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${accessToken}` },
      });
      if (!res.ok && res.status !== 404) {
        throw new Error(`Failed to permanently delete Drive file ${fileId} (${res.status})`);
      }
    },
  };
}

export async function getStoredDriveConfig(redis: RedisAdapter): Promise<StoredDriveConfig | null> {
  const raw = await redis.get(REDIS_KEYS.DRIVE_CONFIG);
  return parseJsonValue<StoredDriveConfig>(raw);
}

export async function getDriveStatus(redis: RedisAdapter): Promise<DriveStatusResponse> {
  const cfg = await getStoredDriveConfig(redis);
  if (!cfg) {
    return { connected: false, folderId: null, connectedAt: null, connectedBy: null };
  }
  return {
    connected: true,
    folderId: cfg.folderId,
    connectedAt: cfg.connectedAt,
    connectedBy: cfg.connectedBy,
  };
}

export async function startAdminDriveOAuth(
  redis: RedisAdapter,
  admin: MemberRecord,
  provider: DriveProvider,
  redirectUriOverride?: string
): Promise<DriveOAuthStartResponse> {
  const state = crypto.randomBytes(24).toString("base64url");
  await redis.set(
    `${REDIS_KEYS.DRIVE_OAUTH_STATE_PREFIX}${state}`,
    JSON.stringify({
      adminId: admin.id,
      adminName: admin.minecraftName,
      redirectUri: redirectUriOverride,
    }),
    { px: OAUTH_STATE_TTL_MS }
  );
  return {
    authUrl: provider.buildAuthUrl(state, redirectUriOverride),
    state,
  };
}

export async function completeAdminDriveOAuth(
  redis: RedisAdapter,
  params: { code: string; state: string; redirectUriOverride?: string },
  provider: DriveProvider,
  now: () => Date = () => new Date()
): Promise<DriveStatusResponse> {
  const stateKey = `${REDIS_KEYS.DRIVE_OAUTH_STATE_PREFIX}${params.state}`;
  const rawState = await redis.get(stateKey);
  if (!rawState) {
    throw new Error("Invalid or expired OAuth state parameter");
  }
  // Consume state atomically: only the first caller that deletes the key may proceed
  const deleted = await redis.del(stateKey);
  if (deleted !== 1) {
    throw new Error("OAuth state parameter was already consumed");
  }

  const stateObj = parseJsonValue<{ adminId: string; adminName: string; redirectUri?: string }>(rawState);
  const effectiveRedirectUri = stateObj?.redirectUri ?? params.redirectUriOverride;
  const { accessToken, refreshToken } = await provider.exchangeAuthCode(params.code, effectiveRedirectUri);
  const folderId = await provider.ensureWorldFolder(accessToken);

  const encrypted = encryptSecret(refreshToken);
  const stored: StoredDriveConfig = {
    refreshToken: encrypted.value,
    encrypted: encrypted.encrypted,
    folderId,
    connectedAt: now().toISOString(),
    connectedBy: stateObj?.adminName ?? "Admin",
  };

  await redis.set(REDIS_KEYS.DRIVE_CONFIG, JSON.stringify(stored));
  return {
    connected: true,
    folderId: stored.folderId,
    connectedAt: stored.connectedAt,
    connectedBy: stored.connectedBy,
  };
}

export async function mintServerDriveAccessToken(
  redis: RedisAdapter,
  provider: DriveProvider,
  now: () => Date = () => new Date()
): Promise<{ accessToken: string; expiresAt: string; folderId: string }> {
  const cfg = await getStoredDriveConfig(redis);
  if (!cfg) {
    throw new Error("Google Drive is not connected. Admin must complete the OAuth setup first.");
  }
  const refreshToken = decryptSecret(cfg.refreshToken, cfg.encrypted);
  const { accessToken, expiresIn } = await provider.refreshAccessToken(refreshToken);
  const expiresAt = new Date(now().getTime() + expiresIn * 1000).toISOString();
  return { accessToken, expiresAt, folderId: cfg.folderId };
}

export async function issueMemberDriveToken(
  redis: RedisAdapter,
  member: MemberRecord,
  request: { purpose: DriveTokenPurpose; epoch?: number },
  provider: DriveProvider,
  now: () => Date = () => new Date()
): Promise<{ ok: true; data: DriveTokenResponse } | { ok: false; status: number; code: string; error: string }> {
  if (request.purpose === "upload") {
    const rawLock = await redis.get(REDIS_KEYS.LOCK);
    const lock = parseJsonValue<Lock>(rawLock);
    if (!lock || lock.host !== member.id || lock.epoch !== request.epoch) {
      return {
        ok: false,
        status: 403,
        code: "NOT_ACTIVE_HOST",
        error: "Only the current host with a valid lock epoch can request an upload token.",
      };
    }
  }

  const cfg = await getStoredDriveConfig(redis);
  if (!cfg) {
    return {
      ok: false,
      status: 503,
      code: "DRIVE_NOT_CONNECTED",
      error: "Google Drive is not connected yet. An admin must authorize Drive first.",
    };
  }

  const minted = await mintServerDriveAccessToken(redis, provider, now);
  return {
    ok: true,
    data: {
      accessToken: minted.accessToken,
      expiresAt: minted.expiresAt,
      folderId: minted.folderId,
      purpose: request.purpose,
    },
  };
}

/**
 * Deletes Drive files for versions older than MAX_RETAINED_VERSIONS (5).
 * Must ONLY be called AFTER a new version has been successfully committed.
 */
export async function pruneOldDriveVersions(
  redis: RedisAdapter,
  provider: DriveProvider
): Promise<{ deletedFileIds: string[]; failedFileIds: string[] }> {
  const allRaw = await redis.lrange(REDIS_KEYS.HISTORY, 0, -1);
  if (allRaw.length <= MAX_RETAINED_VERSIONS) {
    return { deletedFileIds: [], failedFileIds: [] };
  }

  const entries = allRaw
    .map((r) => parseJsonValue<HistoryEntry>(r))
    .filter((e): e is HistoryEntry => e !== null);

  const retained = entries.slice(0, MAX_RETAINED_VERSIONS);
  const expired = entries.slice(MAX_RETAINED_VERSIONS);
  const retainedFileIds = new Set(retained.map((e) => e.fileId));

  const deletedFileIds: string[] = [];
  const failedFileIds: string[] = [];

  let accessToken: string | null = null;
  for (const entry of expired) {
    if (retainedFileIds.has(entry.fileId)) {
      continue; // Never delete a fileId still referenced by a retained version (e.g. restore)
    }
    try {
      if (!accessToken) {
        const minted = await mintServerDriveAccessToken(redis, provider);
        accessToken = minted.accessToken;
      }
      await provider.deleteFilePermanently(accessToken, entry.fileId);
      deletedFileIds.push(entry.fileId);
    } catch {
      failedFileIds.push(entry.fileId);
    }
  }

  if (failedFileIds.length === 0) {
    await redis.ltrim(REDIS_KEYS.HISTORY, 0, MAX_RETAINED_VERSIONS - 1);
  }

  return { deletedFileIds, failedFileIds };
}
