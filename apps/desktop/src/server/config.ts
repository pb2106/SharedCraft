import fsp from "node:fs/promises";
import path from "node:path";
import { DEFAULT_SERVER_PORT } from "@sharedcraft/shared";

export const ENFORCED_SERVER_PROPERTIES: Readonly<Record<string, string>> = {
  "server-ip": "127.0.0.1",
  "server-port": String(DEFAULT_SERVER_PORT),
  "online-mode": "false",
  "white-list": "true",
  "enforce-whitelist": "true",
};

export interface ServerPropertiesOptions {
  levelName?: string;
  customProperties?: Record<string, string>;
}

/**
 * Writes `eula.txt` ONLY when the user has explicitly accepted the Mojang EULA in the UI.
 */
export async function writeEulaFile(serverDir: string, eulaAccepted: boolean): Promise<string> {
  if (!eulaAccepted) {
    throw new Error(
      "EULA_NOT_ACCEPTED: You must explicitly accept the Mojang Minecraft EULA in the SharedCraft UI before starting a server."
    );
  }
  await fsp.mkdir(serverDir, { recursive: true });
  const eulaPath = path.join(serverDir, "eula.txt");
  const content = [
    "# Accepted via SharedCraft Desktop UI",
    `# ${new Date().toISOString()}`,
    "eula=true",
    "",
  ].join("\n");
  await fsp.writeFile(eulaPath, content, "utf8");
  return eulaPath;
}

export function serializeServerProperties(props: Record<string, string>): string {
  const keys = Object.keys(props).sort();
  const lines = ["# Managed by SharedCraft"];
  for (const key of keys) {
    lines.push(`${key}=${props[key] ?? ""}`);
  }
  return lines.join("\n") + "\n";
}

export function parseServerProperties(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const idx = line.indexOf("=");
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    const val = line.slice(idx + 1).trim();
    result[key] = val;
  }
  return result;
}

/**
 * Writes `server.properties`, merging custom settings while ALWAYS enforcing
 * SharedCraft's security and networking invariants:
 *   server-ip=127.0.0.1
 *   server-port=25566
 *   online-mode=false
 *   white-list=true
 *   enforce-whitelist=true
 */
export async function writeServerProperties(
  serverDir: string,
  options: ServerPropertiesOptions = {}
): Promise<string> {
  await fsp.mkdir(serverDir, { recursive: true });
  const propsPath = path.join(serverDir, "server.properties");

  const merged: Record<string, string> = {
    motd: "SharedCraft World",
    "level-name": options.levelName ?? "world",
    ...(options.customProperties ?? {}),
    ...ENFORCED_SERVER_PROPERTIES, // Always wins over any custom override
  };

  await fsp.writeFile(propsPath, serializeServerProperties(merged), "utf8");
  return propsPath;
}
