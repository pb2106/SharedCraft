import { execFile } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { extractWorldZip } from "../storage/zip.js";
import { downloadAndVerifyFile } from "./vanilla.js";

const execFileAsync = promisify(execFile);

export interface DetectedJava {
  javaBin: string;
  majorVersion: number;
  source: "managed" | "system";
}

export interface AdoptiumPlatform {
  os: "windows" | "linux" | "mac";
  arch: "x64" | "aarch64";
}

export function mapPlatformForAdoptium(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch
): AdoptiumPlatform {
  let mappedOs: AdoptiumPlatform["os"];
  if (platform === "win32") mappedOs = "windows";
  else if (platform === "darwin") mappedOs = "mac";
  else if (platform === "linux") mappedOs = "linux";
  else throw new Error(`Unsupported OS for Java auto-download: ${platform}`);

  let mappedArch: AdoptiumPlatform["arch"];
  if (arch === "x64") mappedArch = "x64";
  else if (arch === "arm64") mappedArch = "aarch64";
  else throw new Error(`Unsupported CPU architecture for Java auto-download: ${arch}`);

  return { os: mappedOs, arch: mappedArch };
}

/**
 * Parses `java -version` output into a major version integer (e.g. "1.8.0_402" -> 8, "21.0.5" -> 21).
 */
export function parseJavaMajorVersion(versionOutput: string): number | null {
  const match = /version\s+"(\d+)(?:\.(\d+))?/i.exec(versionOutput);
  if (!match?.[1]) return null;
  const first = Number(match[1]);
  if (first === 1 && match[2]) {
    return Number(match[2]); // Legacy 1.8 -> 8
  }
  return Number.isSafeInteger(first) ? first : null;
}

export async function probeJavaBinary(javaBin: string): Promise<number | null> {
  try {
    const { stdout, stderr } = await execFileAsync(javaBin, ["-version"], { timeout: 10_000 });
    return parseJavaMajorVersion(`${stdout}\n${stderr}`);
  } catch {
    return null;
  }
}

export async function detectSystemJava(
  minMajorVersion: number,
  platform: NodeJS.Platform = process.platform
): Promise<DetectedJava | null> {
  const exeName = platform === "win32" ? "java.exe" : "java";
  const candidates: string[] = [];

  if (process.env.JAVA_HOME) {
    candidates.push(path.join(process.env.JAVA_HOME, "bin", exeName));
  }
  candidates.push(exeName);

  for (const bin of candidates) {
    const major = await probeJavaBinary(bin);
    if (major !== null && major >= minMajorVersion) {
      return { javaBin: bin, majorVersion: major, source: "system" };
    }
  }
  return null;
}

async function findJavaBinaryInDir(rootDir: string, platform: NodeJS.Platform): Promise<string | null> {
  if (!fs.existsSync(rootDir)) return null;
  const exeName = platform === "win32" ? "java.exe" : "java";

  async function search(dir: string, depth: number): Promise<string | null> {
    if (depth > 5) return null;
    const direct = path.join(dir, "bin", exeName);
    if (fs.existsSync(direct)) return direct;

    const entries = await fsp.readdir(dir, { withFileTypes: true });
    for (const e of entries) {
      if (e.isDirectory()) {
        const found = await search(path.join(dir, e.name), depth + 1);
        if (found) return found;
      }
    }
    return null;
  }

  return search(rootDir, 0);
}

interface AdoptiumAssetEntry {
  binary?: {
    package?: {
      link?: string;
      checksum?: string;
      name?: string;
    };
  };
}

/**
 * Ensures a Java runtime of at least `requiredMajorVersion` is available:
 * 1. Checks managed Temurin JRE in `runtimesDir`.
 * 2. Checks system Java (`JAVA_HOME` / `PATH`).
 * 3. Downloads and verifies (SHA-256) the Adoptium Temurin JRE for this OS & CPU.
 */
export async function ensureJavaRuntime(options: {
  requiredMajorVersion: number;
  runtimesDir: string;
  platform?: NodeJS.Platform;
  arch?: string;
  preferSystemJava?: boolean;
  adoptiumApiBase?: string;
  fetchImpl?: typeof fetch;
}): Promise<DetectedJava> {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const fetchImpl = options.fetchImpl ?? fetch;
  const preferSystemJava = options.preferSystemJava ?? true;
  const apiBase = options.adoptiumApiBase ?? "https://api.adoptium.net/v3";

  const managedDir = path.join(options.runtimesDir, `temurin-${options.requiredMajorVersion}`);

  // 1. Check cached managed runtime
  const existingManaged = await findJavaBinaryInDir(managedDir, platform);
  if (existingManaged) {
    const major = await probeJavaBinary(existingManaged);
    if (major !== null && major >= options.requiredMajorVersion) {
      return { javaBin: existingManaged, majorVersion: major, source: "managed" };
    }
  }

  // 2. Check system Java if allowed
  if (preferSystemJava) {
    const systemJava = await detectSystemJava(options.requiredMajorVersion, platform);
    if (systemJava) return systemJava;
  }

  // 3. Download Adoptium Temurin JRE matching OS & CPU
  const mapped = mapPlatformForAdoptium(platform, arch);
  const assetsUrl =
    `${apiBase}/assets/latest/${options.requiredMajorVersion}/hotspot` +
    `?os=${mapped.os}&architecture=${mapped.arch}&image_type=jre`;

  const res = await fetchImpl(assetsUrl);
  if (!res.ok) {
    throw new Error(`Failed to query Adoptium API for Java ${options.requiredMajorVersion} (${res.status})`);
  }
  const assets = (await res.json()) as AdoptiumAssetEntry[];
  const pkg = assets[0]?.binary?.package;
  if (!pkg?.link || !pkg?.checksum || !pkg?.name) {
    throw new Error(
      `No Adoptium Temurin JRE ${options.requiredMajorVersion} asset found for ${mapped.os}/${mapped.arch}`
    );
  }

  await fsp.mkdir(options.runtimesDir, { recursive: true });
  const archivePath = path.join(options.runtimesDir, pkg.name);
  await downloadAndVerifyFile({
    url: pkg.link,
    destPath: archivePath,
    algorithm: "sha256",
    expectedHash: pkg.checksum,
    fetchImpl,
  });

  await fsp.rm(managedDir, { recursive: true, force: true });
  await fsp.mkdir(managedDir, { recursive: true });

  if (pkg.name.endsWith(".zip")) {
    await extractWorldZip(archivePath, managedDir);
  } else if (pkg.name.endsWith(".tar.gz") || pkg.name.endsWith(".tgz")) {
    await execFileAsync("tar", ["-xzf", archivePath, "-C", managedDir]);
  } else {
    throw new Error(`Unsupported JRE archive format: ${pkg.name}`);
  }

  await fsp.rm(archivePath, { force: true }).catch(() => {});

  const javaBin = await findJavaBinaryInDir(managedDir, platform);
  if (!javaBin) {
    throw new Error(`Downloaded Java ${options.requiredMajorVersion} archive did not contain a java binary`);
  }

  if (platform !== "win32") {
    await fsp.chmod(javaBin, 0o755).catch(() => {});
  }

  return {
    javaBin,
    majorVersion: options.requiredMajorVersion,
    source: "managed",
  };
}
