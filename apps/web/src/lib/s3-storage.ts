import crypto from "node:crypto";
import type { StorageProviderType } from "@sharedcraft/shared";
import type { DriveVerificationInput, DriveVerificationResult } from "./drive";

export interface S3StorageConfig {
  provider: "r2" | "s3";
  endpoint: string; // e.g. https://<accountId>.r2.cloudflarestorage.com or https://s3.us-west-004.backblazeb2.com
  region: string; // "auto" for R2, or e.g. "us-west-004" for B2 / "us-east-1" for S3
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
}

export function getActiveStorageProvider(): StorageProviderType {
  const raw = process.env.STORAGE_PROVIDER?.trim().toLowerCase();
  if (raw === "r2" || raw === "cloudflare" || raw === "cloudflare-r2") return "r2";
  if (raw === "s3" || raw === "b2" || raw === "backblaze" || raw === "supabase" || raw === "minio") {
    return "s3";
  }
  return "gdrive";
}

export function getS3StorageConfigFromEnv(
  provider: "r2" | "s3" = getActiveStorageProvider() === "r2" ? "r2" : "s3"
): S3StorageConfig | null {
  if (provider === "r2") {
    const accountId = process.env.R2_ACCOUNT_ID?.trim();
    const bucket = process.env.R2_BUCKET?.trim();
    const accessKeyId = process.env.R2_ACCESS_KEY_ID?.trim();
    const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY?.trim();
    if (!accountId || !bucket || !accessKeyId || !secretAccessKey) return null;
    return {
      provider: "r2",
      endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
      region: "auto",
      bucket,
      accessKeyId,
      secretAccessKey,
    };
  }

  const endpoint = process.env.S3_ENDPOINT?.trim()?.replace(/\/+$/, "");
  const region = process.env.S3_REGION?.trim() || "us-east-1";
  const bucket = process.env.S3_BUCKET?.trim();
  const accessKeyId = process.env.S3_ACCESS_KEY_ID?.trim();
  const secretAccessKey = process.env.S3_SECRET_ACCESS_KEY?.trim();
  if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) return null;
  return {
    provider: "s3",
    endpoint,
    region,
    bucket,
    accessKeyId,
    secretAccessKey,
  };
}

// --- Zero-dependency AWS Signature V4 implementation (R2, Backblaze B2, Supabase S3, MinIO, AWS S3) ---

function sha256Hex(data: string | Buffer): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return crypto.createHmac("sha256", key).update(data, "utf8").digest();
}

function encodeRfc3986(str: string): string {
  return encodeURIComponent(str).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function formatAmzDate(date: Date): { amzDate: string; dateStamp: string } {
  const iso = date.toISOString().replace(/[:-]|\.\d{3}/g, "");
  return {
    amzDate: iso, // YYYYMMDDTHHMMSSZ
    dateStamp: iso.slice(0, 8), // YYYYMMDD
  };
}

function getSigningKey(secretAccessKey: string, dateStamp: string, region: string, service = "s3"): Buffer {
  const kDate = hmacSha256(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, service);
  return hmacSha256(kService, "aws4_request");
}

function buildCanonicalPath(bucket: string, objectKey: string): string {
  const encodedBucket = encodeRfc3986(bucket);
  const encodedKey = objectKey
    .split("/")
    .map((seg) => encodeRfc3986(seg))
    .join("/");
  return `/${encodedBucket}/${encodedKey}`;
}

export function createPresignedS3Url(options: {
  config: S3StorageConfig;
  method: "GET" | "PUT";
  objectKey: string;
  expiresInSec?: number;
  now?: Date;
}): string {
  const { config, method, objectKey } = options;
  const expiresInSec = Math.min(Math.max(options.expiresInSec ?? 900, 60), 3600);
  const now = options.now ?? new Date();
  const { amzDate, dateStamp } = formatAmzDate(now);

  const endpointUrl = new URL(config.endpoint);
  const host = endpointUrl.host;
  const canonicalUri = buildCanonicalPath(config.bucket, objectKey);
  const credentialScope = `${dateStamp}/${config.region}/s3/aws4_request`;

  const queryParams: Array<[string, string]> = [
    ["X-Amz-Algorithm", "AWS4-HMAC-SHA256"],
    ["X-Amz-Credential", `${config.accessKeyId}/${credentialScope}`],
    ["X-Amz-Date", amzDate],
    ["X-Amz-Expires", String(expiresInSec)],
    ["X-Amz-SignedHeaders", "host"],
  ];
  queryParams.sort((a, b) => a[0].localeCompare(b[0]));

  const canonicalQueryString = queryParams
    .map(([k, v]) => `${encodeRfc3986(k)}=${encodeRfc3986(v)}`)
    .join("&");

  const canonicalHeaders = `host:${host}\n`;
  const signedHeaders = "host";
  const payloadHash = "UNSIGNED-PAYLOAD";

  const canonicalRequest = [
    method,
    canonicalUri,
    canonicalQueryString,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join("\n");

  const signingKey = getSigningKey(config.secretAccessKey, dateStamp, config.region, "s3");
  const signature = hmacSha256(signingKey, stringToSign).toString("hex");

  return `${endpointUrl.origin}${canonicalUri}?${canonicalQueryString}&X-Amz-Signature=${signature}`;
}

function buildSignedS3Headers(options: {
  config: S3StorageConfig;
  method: "HEAD" | "DELETE";
  objectKey: string;
  now?: Date;
}): { url: string; headers: Record<string, string> } {
  const { config, method, objectKey } = options;
  const now = options.now ?? new Date();
  const { amzDate, dateStamp } = formatAmzDate(now);

  const endpointUrl = new URL(config.endpoint);
  const host = endpointUrl.host;
  const canonicalUri = buildCanonicalPath(config.bucket, objectKey);
  const payloadHash = sha256Hex("");

  const canonicalHeaders = `host:${host}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${amzDate}\n`;
  const signedHeaders = "host;x-amz-content-sha256;x-amz-date";

  const canonicalRequest = [
    method,
    canonicalUri,
    "",
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const credentialScope = `${dateStamp}/${config.region}/s3/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join("\n");

  const signingKey = getSigningKey(config.secretAccessKey, dateStamp, config.region, "s3");
  const signature = hmacSha256(signingKey, stringToSign).toString("hex");

  const authorization =
    `AWS4-HMAC-SHA256 Credential=${config.accessKeyId}/${credentialScope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`;

  return {
    url: `${endpointUrl.origin}${canonicalUri}`,
    headers: {
      "x-amz-content-sha256": payloadHash,
      "x-amz-date": amzDate,
      authorization,
    },
  };
}

export interface S3ObjectStore {
  readonly config: S3StorageConfig;
  presignUpload(objectKey: string, expiresInSec?: number): string;
  presignDownload(objectKey: string, expiresInSec?: number): string;
  verifyUploadedObject(input: DriveVerificationInput): Promise<DriveVerificationResult>;
  deleteObjectPermanently(objectKey: string): Promise<void>;
}

export function createS3ObjectStore(
  config: S3StorageConfig,
  fetchImpl: typeof fetch = fetch,
  now: () => Date = () => new Date()
): S3ObjectStore {
  return {
    config,
    presignUpload(objectKey: string, expiresInSec = 1800): string {
      return createPresignedS3Url({
        config,
        method: "PUT",
        objectKey,
        expiresInSec,
        now: now(),
      });
    },
    presignDownload(objectKey: string, expiresInSec = 1800): string {
      return createPresignedS3Url({
        config,
        method: "GET",
        objectKey,
        expiresInSec,
        now: now(),
      });
    },
    async verifyUploadedObject(input: DriveVerificationInput): Promise<DriveVerificationResult> {
      const signed = buildSignedS3Headers({
        config,
        method: "HEAD",
        objectKey: input.fileId,
        now: now(),
      });
      const res = await fetchImpl(signed.url, {
        method: "HEAD",
        headers: signed.headers,
      });
      if (res.status === 404) {
        return { ok: false, reason: "Uploaded object not found in bucket" };
      }
      if (!res.ok) {
        return { ok: false, reason: `Storage HEAD verification failed (${res.status})` };
      }
      const actualSize = Number(res.headers.get("content-length"));
      if (!Number.isFinite(actualSize) || actualSize !== input.expectedSize) {
        return {
          ok: false,
          reason: `Size mismatch: expected ${input.expectedSize}, bucket has ${res.headers.get("content-length") ?? "missing"}`,
        };
      }
      const metaSha = res.headers.get("x-amz-meta-sha256")?.toLowerCase();
      if (metaSha && metaSha !== input.expectedSha256.toLowerCase()) {
        return {
          ok: false,
          reason: `SHA-256 metadata mismatch: expected ${input.expectedSha256}, bucket has ${metaSha}`,
        };
      }
      return { ok: true };
    },
    async deleteObjectPermanently(objectKey: string): Promise<void> {
      const signed = buildSignedS3Headers({
        config,
        method: "DELETE",
        objectKey,
        now: now(),
      });
      const res = await fetchImpl(signed.url, {
        method: "DELETE",
        headers: signed.headers,
      });
      if (!res.ok && res.status !== 404) {
        throw new Error(`Failed to delete object ${objectKey} (${res.status})`);
      }
    },
  };
}
