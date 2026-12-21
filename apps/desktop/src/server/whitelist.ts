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
