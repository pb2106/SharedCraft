import crypto from "node:crypto";

/**
 * Computes the exact Minecraft Java Edition offline-mode player UUID.
 * Minecraft uses Java's `UUID.nameUUIDFromBytes(("OfflinePlayer:" + name).getBytes(UTF_8))`,
 * which is RFC 4122 Version 3 (MD5) name-based UUID. Case-sensitive!
 */
export function offlinePlayerUuid(minecraftName: string): string {
  const hash = crypto.createHash("md5").update(`OfflinePlayer:${minecraftName}`, "utf8").digest();
  // Set version to 3 (0011)
  hash[6] = (hash[6]! & 0x0f) | 0x30;
  // Set RFC 4122 variant (10xx)
  hash[8] = (hash[8]! & 0x3f) | 0x80;

  const hex = hash.toString("hex");
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20, 32),
  ].join("-");
}
