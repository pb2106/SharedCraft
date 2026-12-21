import type { ServerType } from "@sharedcraft/shared";

export interface ServerDownloadInfo {
  mcVersion: string;
  serverType: ServerType;
  downloadUrl: string;
  hashAlgorithm: "sha1" | "sha256";
  expectedHash: string;
  size?: number;
  javaMajorVersion: number;
  jarFileName: string;
}

export interface PrepareServerOptions {
  serverDir: string;
  cacheDir: string;
  mcVersion: string;
  fetchImpl?: typeof fetch;
}

export interface PreparedServer {
  jarPath: string;
  javaMajorVersion: number;
  launchArgs: string[];
}

/**
 * Pluggable server-type interface.
 * Phase 3 implements Vanilla; Phase 7 adds Fabric, Paper, and Forge behind this same interface.
 */
export interface ServerTypeAdapter {
  readonly type: ServerType;
  resolveDownload(mcVersion: string, fetchImpl?: typeof fetch): Promise<ServerDownloadInfo>;
  prepareServer(options: PrepareServerOptions): Promise<PreparedServer>;
  getWorldFolderNames(levelName: string): string[];
}
