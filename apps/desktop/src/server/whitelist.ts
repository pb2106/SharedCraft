import fsp from "node:fs/promises";
import path from "node:path";
import { offlinePlayerUuid } from "@sharedcraft/shared";

export interface WhitelistEntry {
  uuid: string;
  name: string;
}

export function buildOfflineWhitelist(minecraftNames: string[]): WhitelistEntry[] {
  const seen = new Set<string>();
  const entries: WhitelistEntry[] = [];

  for (const rawName of minecraftNames) {
    const name = rawName.trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    entries.push({
      uuid: offlinePlayerUuid(name),
      name,
    });
  }

  return entries;
}

/**
 * Writes Minecraft's `whitelist.json` with exact offline-mode UUID v3 entries
 * (`UUID.nameUUIDFromBytes("OfflinePlayer:" + name)`).
 */
export async function writeWhitelistFile(
  serverDir: string,
  minecraftNames: string[]
): Promise<{ filePath: string; entries: WhitelistEntry[] }> {
  await fsp.mkdir(serverDir, { recursive: true });
  const entries = buildOfflineWhitelist(minecraftNames);
  const filePath = path.join(serverDir, "whitelist.json");
  await fsp.writeFile(filePath, JSON.stringify(entries, null, 2) + "\n", "utf8");
  return { filePath, entries };
}

/**
 * Updates `whitelist.json` with offline-mode UUIDs and, if the server is running,
 * sends `whitelist reload` via stdin so changes take effect live without a restart.
 */
export async function syncWhitelistLive(
  serverDir: string,
  minecraftNames: string[],
  runner?: { getState(): string; sendCommand(cmd: string): void }
): Promise<{ filePath: string; entries: WhitelistEntry[]; reloadedLive: boolean }> {
  const result = await writeWhitelistFile(serverDir, minecraftNames);
  let reloadedLive = false;
  if (runner && runner.getState() === "running") {
    runner.sendCommand("whitelist reload");
    reloadedLive = true;
  }
  return { ...result, reloadedLive };
}

