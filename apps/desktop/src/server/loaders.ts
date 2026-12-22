import { spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import type { ServerType } from "@sharedcraft/shared";
import { ensureJavaRuntime } from "./java.js";
import type { PrepareServerOptions, PreparedServer, ServerDownloadInfo, ServerTypeAdapter } from "./types.js";
import { downloadAndVerifyFile, VanillaServerAdapter } from "./vanilla.js";

async function runInstallerProcess(
  command: string,
  args: string[],
  cwd: string,
  timeoutMs = 300_000
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const tail: string[] = [];
    const collect = (chunk: Buffer) => {
      const lines = chunk.toString("utf8").split(/\r?\n/);
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        tail.push(trimmed);
        if (tail.length > 10) tail.shift();
      }
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);

    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      reject(new Error(`Server installer timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });

    child.on("exit", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) {
        resolve();
      } else {
        const suffix = tail.length > 0 ? `\nLast output:\n${tail.slice(-6).join("\n")}` : "";
        reject(new Error(`Server installer exited with code ${code ?? "null"}${suffix}`));
      }
    });
  });
}

export const SHAREDCRAFT_USER_AGENT = "SharedCraft/0.1.0 (https://github.com/sharedcraft)";

export function inferJavaMajorForMcVersion(mcVersion: string): number {
  const parts = mcVersion.split(".").map((n) => Number.parseInt(n, 10));
  const major = parts[0] ?? 1;
  const minor = parts[1] ?? 21;
  const patch = parts[2] ?? 0;
  if (major > 1) return 21;
  if (minor > 20 || (minor === 20 && patch >= 5)) return 21;
  if (minor >= 18) return 17;
  if (minor === 17) return 16;
  return 8;
}

// --- Fabric Meta API v2 ---

export class FabricServerAdapter implements ServerTypeAdapter {
  readonly type = "fabric" as const;

  constructor(private readonly metaBaseUrl = "https://meta.fabricmc.net/v2") {}

  async resolveDownload(mcVersion: string, fetchImpl: typeof fetch = fetch): Promise<ServerDownloadInfo> {
    const loaderRes = await fetchImpl(`${this.metaBaseUrl}/versions/loader/${encodeURIComponent(mcVersion)}`, {
      headers: { "user-agent": SHAREDCRAFT_USER_AGENT },
    });
    if (!loaderRes.ok) {
      throw new Error(`Fabric Meta API failed for MC ${mcVersion} (${loaderRes.status})`);
    }
    const loaders = (await loaderRes.json()) as Array<{ loader: { version: string; stable: boolean } }>;
    const chosenLoader = loaders.find((l) => l.loader.stable) ?? loaders[0];
    if (!chosenLoader?.loader?.version) {
      throw new Error(`No Fabric loader version found for Minecraft ${mcVersion}`);
    }

    const instRes = await fetchImpl(`${this.metaBaseUrl}/versions/installer`, {
      headers: { "user-agent": SHAREDCRAFT_USER_AGENT },
    });
    if (!instRes.ok) {
      throw new Error(`Fabric installer metadata failed (${instRes.status})`);
    }
    const installers = (await instRes.json()) as Array<{ version: string; stable: boolean }>;
    const chosenInst = installers.find((i) => i.stable) ?? installers[0];
    if (!chosenInst?.version) {
      throw new Error("No Fabric installer version found");
    }

    const downloadUrl =
      `${this.metaBaseUrl}/versions/loader/${encodeURIComponent(mcVersion)}` +
      `/${encodeURIComponent(chosenLoader.loader.version)}` +
      `/${encodeURIComponent(chosenInst.version)}/server/jar`;

    return {
      mcVersion,
      serverType: "fabric",
      downloadUrl,
      hashAlgorithm: "sha256",
      expectedHash: "", // Fabric Meta v2 server/jar endpoint does not publish a pre-download hash
      javaMajorVersion: inferJavaMajorForMcVersion(mcVersion),
      jarFileName: `fabric-server-${mcVersion}-${chosenLoader.loader.version}.jar`,
    };
  }

  async prepareServer(options: PrepareServerOptions): Promise<PreparedServer> {
    const fetchImpl = options.fetchImpl ?? fetch;
    const info = await this.resolveDownload(options.mcVersion, fetchImpl);
    const cachedJar = path.join(options.cacheDir, "fabric", info.mcVersion, info.jarFileName);

    if (!fs.existsSync(cachedJar)) {
      await fsp.mkdir(path.dirname(cachedJar), { recursive: true });
      const res = await fetchImpl(info.downloadUrl, {
        headers: { "user-agent": SHAREDCRAFT_USER_AGENT },
      });
      if (!res.ok) {
        throw new Error(`Failed to download Fabric server jar (${res.status})`);
      }
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length < 4 || buf[0] !== 0x50 || buf[1] !== 0x4b) {
        throw new Error("Downloaded Fabric server jar is not a valid ZIP/JAR archive");
      }
      await fsp.writeFile(cachedJar, buf);
    }

    await fsp.mkdir(options.serverDir, { recursive: true });
    const targetJar = path.join(options.serverDir, "fabric-server-launch.jar");
    await fsp.copyFile(cachedJar, targetJar);

    return {
      jarPath: path.resolve(targetJar),
      javaMajorVersion: info.javaMajorVersion,
      launchArgs: ["-jar", "fabric-server-launch.jar", "nogui"],
    };
  }

  getWorldFolderNames(levelName: string): string[] {
    return [levelName];
  }
}

// --- PaperMC Fill API v3 ---

interface PaperFillBuild {
  id?: number;
  build?: number;
  channel?: string;
  downloads?: {
    "server:default"?: {
      name: string;
      url: string;
      size: number;
      checksums?: {
        sha256?: string;
      };
    };
  };
}

export class PaperServerAdapter implements ServerTypeAdapter {
  readonly type = "paper" as const;

  constructor(private readonly fillBaseUrl = "https://fill.papermc.io/v3") {}

  async resolveDownload(mcVersion: string, fetchImpl: typeof fetch = fetch): Promise<ServerDownloadInfo> {
    const url = `${this.fillBaseUrl}/projects/paper/versions/${encodeURIComponent(mcVersion)}/builds`;
    const res = await fetchImpl(url, {
      headers: { "user-agent": SHAREDCRAFT_USER_AGENT },
    });
    if (!res.ok) {
      throw new Error(`PaperMC Fill v3 API failed for MC ${mcVersion} (${res.status})`);
    }
    const builds = (await res.json()) as PaperFillBuild[];
    const stableBuilds = builds.filter((b) => b.channel === "STABLE");
    const chosen = (stableBuilds.length > 0 ? stableBuilds[stableBuilds.length - 1] : builds[builds.length - 1]);
    const dl = chosen?.downloads?.["server:default"];
    const sha256 = dl?.checksums?.sha256;

    if (!dl?.url || !sha256) {
      throw new Error(`No PaperMC Fill v3 download with SHA-256 found for MC ${mcVersion}`);
    }

    return {
      mcVersion,
      serverType: "paper",
      downloadUrl: dl.url,
      hashAlgorithm: "sha256",
      expectedHash: sha256.toLowerCase(),
      size: dl.size,
      javaMajorVersion: inferJavaMajorForMcVersion(mcVersion),
      jarFileName: dl.name || `paper-${mcVersion}.jar`,
    };
  }

  async prepareServer(options: PrepareServerOptions): Promise<PreparedServer> {
    const fetchImpl = options.fetchImpl ?? fetch;
    const info = await this.resolveDownload(options.mcVersion, fetchImpl);
    const cachedJar = path.join(options.cacheDir, "paper", info.mcVersion, info.jarFileName);

    const customFetch: typeof fetch = (input, init) => {
      const headers = new Headers(init?.headers);
      if (!headers.has("user-agent")) headers.set("user-agent", SHAREDCRAFT_USER_AGENT);
      return fetchImpl(input, { ...init, headers });
    };

    await downloadAndVerifyFile({
      url: info.downloadUrl,
      destPath: cachedJar,
      algorithm: "sha256",
      expectedHash: info.expectedHash,
      fetchImpl: customFetch,
    });

    await fsp.mkdir(options.serverDir, { recursive: true });
    const targetJar = path.join(options.serverDir, "paper-server.jar");
    await fsp.copyFile(cachedJar, targetJar);

    return {
      jarPath: path.resolve(targetJar),
      javaMajorVersion: info.javaMajorVersion,
      launchArgs: ["-jar", "paper-server.jar", "nogui"],
    };
  }

  getWorldFolderNames(levelName: string): string[] {
    return [levelName, `${levelName}_nether`, `${levelName}_the_end`];
  }
}

// --- Minecraft Forge Installer ---

export class ForgeServerAdapter implements ServerTypeAdapter {
  readonly type = "forge" as const;

  constructor(
    private readonly options?: {
      promotionsUrl?: string;
      mavenBaseUrl?: string;
      runtimesDir?: string;
      platform?: NodeJS.Platform;
      loaderVersion?: string;
      installRunner?: (javaBin: string, installerJar: string, serverDir: string) => Promise<void>;
    }
  ) {}

  async resolveDownload(mcVersion: string, fetchImpl: typeof fetch = fetch): Promise<ServerDownloadInfo> {
    const promoUrl =
      this.options?.promotionsUrl ??
      "https://files.minecraftforge.net/net/minecraftforge/forge/promotions_slim.json";
    const mavenBase =
      this.options?.mavenBaseUrl ?? "https://maven.minecraftforge.net/net/minecraftforge/forge";

    let forgeVer = this.options?.loaderVersion?.trim();
    if (forgeVer) {
      // Allow both "47.3.0" and "1.20.1-47.3.0"
      const prefix = `${mcVersion}-`;
      if (forgeVer.startsWith(prefix)) {
        forgeVer = forgeVer.slice(prefix.length);
      }
    } else {
      const res = await fetchImpl(promoUrl, {
        headers: { "user-agent": SHAREDCRAFT_USER_AGENT },
      });
      if (!res.ok) {
        throw new Error(`Forge promotions_slim.json fetch failed (${res.status})`);
      }
      const data = (await res.json()) as { promos?: Record<string, string> };
      forgeVer =
        data.promos?.[`${mcVersion}-recommended`] ?? data.promos?.[`${mcVersion}-latest`];
    }
    if (!forgeVer) {
      throw new Error(`No Forge version found for Minecraft ${mcVersion}`);
    }

    const fullVer = `${mcVersion}-${forgeVer}`;
    const jarFileName = `forge-${fullVer}-installer.jar`;
    const downloadUrl = `${mavenBase}/${encodeURIComponent(fullVer)}/${encodeURIComponent(jarFileName)}`;

    const shaRes = await fetchImpl(`${downloadUrl}.sha1`, {
      headers: { "user-agent": SHAREDCRAFT_USER_AGENT },
    });
    if (!shaRes.ok) {
      throw new Error(`Forge installer SHA-1 fetch failed for ${fullVer} (${shaRes.status}). Check that the Forge version exists.`);
    }
    const expectedSha1 = (await shaRes.text()).trim().split(/\s+/)[0]?.toLowerCase() ?? "";
    if (!/^[a-f0-9]{40}$/.test(expectedSha1)) {
      throw new Error(`Invalid Forge SHA-1 checksum: ${expectedSha1}`);
    }

    return {
      mcVersion,
      serverType: "forge",
      downloadUrl,
      hashAlgorithm: "sha1",
      expectedHash: expectedSha1,
      javaMajorVersion: inferJavaMajorForMcVersion(mcVersion),
      jarFileName,
    };
  }

  async prepareServer(options: PrepareServerOptions): Promise<PreparedServer> {
    const info = await this.resolveDownload(options.mcVersion, options.fetchImpl);
    const fullVer = info.jarFileName.replace(/^forge-/, "").replace(/-installer\.jar$/, "");
    const cachedInstaller = path.join(options.cacheDir, "forge", fullVer, info.jarFileName);

    await downloadAndVerifyFile({
      url: info.downloadUrl,
      destPath: cachedInstaller,
      algorithm: "sha1",
      expectedHash: info.expectedHash,
      fetchImpl: options.fetchImpl,
    });

    await fsp.mkdir(options.serverDir, { recursive: true });
    const platform = this.options?.platform ?? process.platform;
    const argsFileRel = path.posix.join(
      "libraries",
      "net",
      "minecraftforge",
      "forge",
      fullVer,
      platform === "win32" ? "win_args.txt" : "unix_args.txt"
    );
    const argsFileFull = path.join(options.serverDir, ...argsFileRel.split("/"));

    if (!fs.existsSync(argsFileFull)) {
      if (this.options?.installRunner) {
        await this.options.installRunner("java", cachedInstaller, options.serverDir);
      } else {
        const java = await ensureJavaRuntime({
          requiredMajorVersion: info.javaMajorVersion,
          runtimesDir: this.options?.runtimesDir ?? path.join(options.cacheDir, "runtimes"),
          fetchImpl: options.fetchImpl,
        });
        await runInstallerProcess(
          java.javaBin,
          ["-jar", cachedInstaller, "--installServer", options.serverDir],
          options.serverDir,
          300_000
        );
      }
    }

    return {
      jarPath: path.resolve(cachedInstaller),
      javaMajorVersion: info.javaMajorVersion,
      launchArgs: [`@${argsFileRel}`, "nogui"],
    };
  }

  getWorldFolderNames(levelName: string): string[] {
    return [levelName];
  }
}

export function getServerAdapter(
  serverType: ServerType,
  options?: { loaderVersion?: string }
): ServerTypeAdapter {
  switch (serverType) {
    case "vanilla":
      return new VanillaServerAdapter();
    case "fabric":
      return new FabricServerAdapter();
    case "paper":
      return new PaperServerAdapter();
    case "forge":
      return new ForgeServerAdapter({ loaderVersion: options?.loaderVersion });
  }
}
