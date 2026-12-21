import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { PrepareServerOptions, PreparedServer, ServerDownloadInfo, ServerTypeAdapter } from "./types.js";

export const MOJANG_VERSION_MANIFEST_V2_URL =
  "https://piston-meta.mojang.com/mc/game/version_manifest_v2.json";

interface MojangManifestV2 {
  latest: {
    release: string;
    snapshot: string;
  };
  versions: Array<{
    id: string;
    type: string;
    url: string;
    sha1: string;
  }>;
}

interface MojangVersionJson {
  id: string;
  javaVersion?: {
    component?: string;
    majorVersion?: number;
  };
  downloads?: {
    server?: {
      sha1: string;
      size: number;
      url: string;
    };
  };
}

export async function computeFileHash(
  filePath: string,
  algorithm: "sha1" | "sha256"
): Promise<{ hash: string; size: number }> {
  const hasher = crypto.createHash(algorithm);
  let size = 0;
  await new Promise<void>((resolve, reject) => {
    const stream = fs.createReadStream(filePath);
    stream.on("data", (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      size += buf.length;
      hasher.update(buf);
    });
    stream.on("error", reject);
    stream.on("end", resolve);
  });
  return { hash: hasher.digest("hex"), size };
}

export async function downloadAndVerifyFile(options: {
  url: string;
  destPath: string;
  algorithm: "sha1" | "sha256";
  expectedHash: string;
  fetchImpl?: typeof fetch;
}): Promise<string> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const expected = options.expectedHash.toLowerCase();

  if (fs.existsSync(options.destPath)) {
    const existing = await computeFileHash(options.destPath, options.algorithm);
    if (existing.hash === expected) {
      return path.resolve(options.destPath);
    }
  }

  await fsp.mkdir(path.dirname(path.resolve(options.destPath)), { recursive: true });
  const tempPath = `${options.destPath}.tmp-${crypto.randomBytes(4).toString("hex")}`;

  try {
    const res = await fetchImpl(options.url);
    if (!res.ok || !res.body) {
      throw new Error(`Failed to download ${options.url} (${res.status})`);
    }
    const readable = Readable.fromWeb(res.body as unknown as import("node:stream/web").ReadableStream);
    await pipeline(readable, fs.createWriteStream(tempPath));

    const verified = await computeFileHash(tempPath, options.algorithm);
    if (verified.hash !== expected) {
      throw new Error(
        `Hash mismatch for ${options.url}: expected ${options.algorithm} ${expected}, got ${verified.hash}`
      );
    }

    await fsp.rename(tempPath, options.destPath);
    return path.resolve(options.destPath);
  } catch (err) {
    await fsp.rm(tempPath, { force: true }).catch(() => {});
    throw err;
  }
}

export class VanillaServerAdapter implements ServerTypeAdapter {
  readonly type = "vanilla" as const;

  constructor(private readonly manifestUrl: string = MOJANG_VERSION_MANIFEST_V2_URL) {}

  async resolveDownload(
    mcVersion: string,
    fetchImpl: typeof fetch = fetch
  ): Promise<ServerDownloadInfo> {
    const manifestRes = await fetchImpl(this.manifestUrl);
    if (!manifestRes.ok) {
      throw new Error(`Failed to fetch Mojang version manifest (${manifestRes.status})`);
    }
    const manifest = (await manifestRes.json()) as MojangManifestV2;

    const targetId = mcVersion === "latest" ? manifest.latest.release : mcVersion;
    const entry = manifest.versions.find((v) => v.id === targetId);
    if (!entry) {
      throw new Error(`Minecraft version "${targetId}" not found in Mojang version manifest`);
    }

    const versionRes = await fetchImpl(entry.url);
    if (!versionRes.ok) {
      throw new Error(`Failed to fetch Mojang version JSON for ${targetId} (${versionRes.status})`);
    }
    const versionRaw = await versionRes.text();
    const versionSha1 = crypto.createHash("sha1").update(versionRaw, "utf8").digest("hex");
    if (entry.sha1 && versionSha1 !== entry.sha1.toLowerCase()) {
      throw new Error(
        `Mojang version JSON SHA-1 mismatch for ${targetId}: expected ${entry.sha1}, got ${versionSha1}`
      );
    }

    const versionJson = JSON.parse(versionRaw) as MojangVersionJson;
    const serverDownload = versionJson.downloads?.server;
    if (!serverDownload?.url || !serverDownload?.sha1) {
      throw new Error(`Minecraft version "${targetId}" does not provide a dedicated server download`);
    }

    const javaMajorVersion = versionJson.javaVersion?.majorVersion ?? 21;

    return {
      mcVersion: versionJson.id,
      serverType: "vanilla",
      downloadUrl: serverDownload.url,
      hashAlgorithm: "sha1",
      expectedHash: serverDownload.sha1.toLowerCase(),
      size: serverDownload.size,
      javaMajorVersion,
      jarFileName: "server.jar",
    };
  }

  async prepareServer(options: PrepareServerOptions): Promise<PreparedServer> {
    const info = await this.resolveDownload(options.mcVersion, options.fetchImpl);
    const cachedJar = path.join(options.cacheDir, "vanilla", info.mcVersion, info.jarFileName);

    await downloadAndVerifyFile({
      url: info.downloadUrl,
      destPath: cachedJar,
      algorithm: info.hashAlgorithm,
      expectedHash: info.expectedHash,
      fetchImpl: options.fetchImpl,
    });

    await fsp.mkdir(options.serverDir, { recursive: true });
    const targetJar = path.join(options.serverDir, info.jarFileName);
    await fsp.copyFile(cachedJar, targetJar);

    return {
      jarPath: path.resolve(targetJar),
      javaMajorVersion: info.javaMajorVersion,
      launchArgs: ["-jar", info.jarFileName, "nogui"],
    };
  }

  getWorldFolderNames(levelName: string): string[] {
    return [levelName];
  }
}
