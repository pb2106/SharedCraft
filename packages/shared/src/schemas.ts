import { z } from "zod";
import {
  DEFAULT_CHECKPOINT_INTERVAL_SEC,
  MAX_CHECKPOINT_INTERVAL_SEC,
  MIN_CHECKPOINT_INTERVAL_SEC,
} from "./constants.js";

export const MinecraftNameSchema = z
  .string()
  .min(3)
  .max(16)
  .regex(/^[A-Za-z0-9_]+$/, "Minecraft username must be 3-16 alphanumeric/underscore characters");

export const Sha256Schema = z
  .string()
  .regex(/^[a-fA-F0-9]{64}$/, "Must be a valid 64-character hex SHA-256 hash")
  .transform((v) => v.toLowerCase());

export const HostAddressSchema = z
  .string()
  .trim()
  .min(3)
  .max(255)
  .regex(
    /^[a-zA-Z0-9.-]+(?::\d{1,5})?$/,
    "Address must be a valid hostname or host:port (e.g. example.gl.joinmc.link or host:25565)"
  );

export const MemberRoleSchema = z.enum(["admin", "member"]);
export type MemberRole = z.infer<typeof MemberRoleSchema>;

export const ServerTypeSchema = z.enum(["vanilla", "fabric", "paper", "forge"]);
export type ServerType = z.infer<typeof ServerTypeSchema>;

export const LockSchema = z.object({
  host: z.string().min(1),
  hostName: MinecraftNameSchema,
  address: HostAddressSchema,
  epoch: z.number().int().positive(),
  acquiredAt: z.string().datetime(),
  lastHeartbeat: z.string().datetime(),
});
export type Lock = z.infer<typeof LockSchema>;

export const HistoryEntrySchema = z.object({
  version: z.number().int().positive(),
  fileId: z.string().min(1).max(256),
  sha256: Sha256Schema,
  size: z.number().int().nonnegative(),
  host: z.string().min(1),
  hostName: MinecraftNameSchema,
  time: z.string().datetime(),
});
export type HistoryEntry = z.infer<typeof HistoryEntrySchema>;

export const MemberRecordSchema = z.object({
  id: z.string().min(1),
  minecraftName: MinecraftNameSchema,
  tokenHash: Sha256Schema,
  role: MemberRoleSchema,
  canHost: z.boolean(),
  revoked: z.boolean().default(false),
  createdAt: z.string().datetime(),
  revokedAt: z.string().datetime().optional(),
});
export type MemberRecord = z.infer<typeof MemberRecordSchema>;

export const PublicMemberSchema = MemberRecordSchema.omit({ tokenHash: true });
export type PublicMember = z.infer<typeof PublicMemberSchema>;

export const ModEntrySchema = z.object({
  name: z.string().min(1).max(128),
  filename: z.string().min(1).max(255),
  sha256: Sha256Schema,
  url: z.string().url().optional(),
});
export type ModEntry = z.infer<typeof ModEntrySchema>;

export const SettingsSchema = z.object({
  mcVersion: z.string().min(1).max(32),
  serverType: ServerTypeSchema.default("vanilla"),
  serverProperties: z.record(z.string(), z.string()).default({}),
  mods: z.array(ModEntrySchema).default([]),
  whitelist: z.array(MinecraftNameSchema).default([]),
  checkpointIntervalSec: z
    .number()
    .int()
    .min(MIN_CHECKPOINT_INTERVAL_SEC)
    .max(MAX_CHECKPOINT_INTERVAL_SEC)
    .default(DEFAULT_CHECKPOINT_INTERVAL_SEC),
  memoryMinMb: z.number().int().min(512).max(32768).default(1024),
  memoryMaxMb: z.number().int().min(512).max(65536).default(2048),
  maxCrashRestarts: z.number().int().min(0).max(5).default(3),
});
export type Settings = z.infer<typeof SettingsSchema>;

// --- API Request Schemas ---

export const JoinRequestSchema = z.object({
  address: HostAddressSchema.optional(),
});
export type JoinRequest = z.infer<typeof JoinRequestSchema>;

export const HeartbeatRequestSchema = z.object({
  epoch: z.number().int().positive(),
});
export type HeartbeatRequest = z.infer<typeof HeartbeatRequestSchema>;

export const ReleaseReasonSchema = z.enum(["handover", "end_session"]).default("end_session");
export type ReleaseReason = z.infer<typeof ReleaseReasonSchema>;

export const ReleaseRequestSchema = z.object({
  epoch: z.number().int().positive(),
  reason: ReleaseReasonSchema.optional(),
});
export type ReleaseRequest = z.infer<typeof ReleaseRequestSchema>;

export const SessionModeSchema = z.enum(["active", "handover", "ended"]);
export type SessionMode = z.infer<typeof SessionModeSchema>;

export interface SessionState {
  mode: SessionMode;
  updatedAt: string;
  lastHostName?: string;
}

export const CommitRequestSchema = z.object({
  epoch: z.number().int().positive(),
  parent: z.number().int().nonnegative(),
  fileId: z.string().trim().min(1).max(256),
  sha256: Sha256Schema,
  size: z.number().int().nonnegative(),
});
export type CommitRequest = z.infer<typeof CommitRequestSchema>;

export const CreateMemberRequestSchema = z.object({
  minecraftName: MinecraftNameSchema,
  role: MemberRoleSchema.default("member"),
  canHost: z.boolean().default(true),
});
export type CreateMemberRequest = z.infer<typeof CreateMemberRequestSchema>;

// --- API Response Types ---

export interface StatusResponse {
  lock: Lock | null;
  latest: HistoryEntry | null;
  sessionState: SessionState | null;
  serverTime: string;
}

export interface JoinResponse {
  role: "host" | "guest";
  lock: Lock | null;
  latest: HistoryEntry | null;
}

export interface HeartbeatResponse {
  ok: true;
  epoch: number;
  ttlMs: number;
}

export interface ReleaseResponse {
  ok: true;
}

export interface CommitResponse {
  version: number;
  entry: HistoryEntry;
}

export interface CreateMemberResponse {
  member: PublicMember;
  token: string;
}

export interface ApiErrorResponse {
  error: string;
  code?: string;
  minVersion?: string;
  details?: unknown;
}

// --- Phase 2: Drive Storage Schemas ---

export const DriveTokenPurposeSchema = z.enum(["download", "upload"]);
export type DriveTokenPurpose = z.infer<typeof DriveTokenPurposeSchema>;

export const DriveTokenRequestSchema = z
  .object({
    purpose: DriveTokenPurposeSchema,
    epoch: z.number().int().positive().optional(),
  })
  .refine((data) => data.purpose !== "upload" || data.epoch !== undefined, {
    message: "epoch is required when requesting an upload token",
    path: ["epoch"],
  });
export type DriveTokenRequest = z.infer<typeof DriveTokenRequestSchema>;

export interface DriveTokenResponse {
  accessToken: string;
  expiresAt: string;
  folderId: string;
  purpose: DriveTokenPurpose;
}

export interface DriveOAuthStartResponse {
  authUrl: string;
  state: string;
}

export interface DriveStatusResponse {
  connected: boolean;
  folderId: string | null;
  connectedAt: string | null;
  connectedBy: string | null;
}

// --- Phase 4: Single-Use Join Ticket Schemas ---

export const RedeemTicketRequestSchema = z.object({
  ticket: z.string().min(16).max(256),
  epoch: z.number().int().positive(),
});
export type RedeemTicketRequest = z.infer<typeof RedeemTicketRequestSchema>;

export interface IssueTicketResponse {
  ticket: string;
  epoch: number;
  expiresAt: string;
  hostAddress: string;
  hostId: string;
}

export interface RedeemTicketResponse {
  ok: true;
  memberId: string;
  minecraftName: string;
  epoch: number;
}

// --- Phase 6: Dashboard, Settings, Progress & Restore ---

export const DashboardLoginRequestSchema = z.object({
  token: z.string().min(10).max(256),
});
export type DashboardLoginRequest = z.infer<typeof DashboardLoginRequestSchema>;

export const RestoreVersionRequestSchema = z.object({
  targetVersion: z.number().int().positive(),
});
export type RestoreVersionRequest = z.infer<typeof RestoreVersionRequestSchema>;

export const HostProgressStageSchema = z.enum([
  "idle",
  "pulling",
  "starting",
  "running",
  "checkpointing",
  "uploading",
  "stopping",
]);
export type HostProgressStage = z.infer<typeof HostProgressStageSchema>;

export const HostProgressSchema = z.object({
  stage: HostProgressStageSchema,
  percent: z.number().min(0).max(100).optional(),
  message: z.string().max(256).optional(),
  updatedAt: z.string().datetime().optional(),
});
export type HostProgress = z.infer<typeof HostProgressSchema>;

export const StorageProviderTypeSchema = z.enum(["gdrive", "r2", "s3"]);
export type StorageProviderType = z.infer<typeof StorageProviderTypeSchema>;

export const StorageTransferRequestSchema = z
  .object({
    purpose: DriveTokenPurposeSchema,
    epoch: z.number().int().positive().optional(),
    fileId: z.string().min(1).max(512).optional(),
    fileName: z.string().min(1).max(255).optional(),
    sha256: Sha256Schema.optional(),
  })
  .refine((data) => data.purpose !== "upload" || data.epoch !== undefined, {
    message: "epoch is required when requesting an upload transfer",
    path: ["epoch"],
  })
  .refine((data) => data.purpose !== "download" || data.fileId !== undefined, {
    message: "fileId is required when requesting a download transfer",
    path: ["fileId"],
  });
export type StorageTransferRequest = z.infer<typeof StorageTransferRequestSchema>;

export type StorageTransferResponse =
  | {
      provider: "gdrive";
      purpose: DriveTokenPurpose;
      accessToken: string;
      expiresAt: string;
      folderId: string;
    }
  | {
      provider: "r2" | "s3";
      purpose: DriveTokenPurpose;
      method: "PUT" | "GET";
      presignedUrl: string;
      fileId: string; // S3/R2 object key
      expiresAt: string;
      requiredHeaders?: Record<string, string>;
    };

export interface DashboardOverviewResponse {
  me: PublicMember;
  lock: Lock | null;
  latest: HistoryEntry | null;
  history: HistoryEntry[];
  sessionState: SessionState | null;
  settings: Settings;
  progress: HostProgress | null;
  driveConnected: boolean;
  storageProvider: StorageProviderType;
  storageReady: boolean;
  serverTime: string;
}




