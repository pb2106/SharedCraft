import fs from "node:fs";
import path from "node:path";
import { MinecraftNameSchema } from "@sharedcraft/shared";
import { createMember } from "../src/lib/members";
import { getRedis } from "../src/lib/redis";

function loadDotEnvIfPresent(filePath: string): void {
  if (!fs.existsSync(filePath)) return;
  const content = fs.readFileSync(filePath, "utf8");
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    let val = trimmed.slice(eqIdx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!process.env[key]) {
      process.env[key] = val;
    }
  }
}

async function main() {
  loadDotEnvIfPresent(path.resolve(process.cwd(), ".env.local"));
  loadDotEnvIfPresent(path.resolve(process.cwd(), "../../.env.local"));

  if (!process.env.UPSTASH_REDIS_REST_URL || !process.env.UPSTASH_REDIS_REST_TOKEN) {
    console.error(
      "Missing UPSTASH_REDIS_REST_URL or UPSTASH_REDIS_REST_TOKEN.\n" +
        "Set them in apps/web/.env.local (or root .env.local) and re-run `pnpm seed:admin`."
    );
    process.exit(1);
  }

  const rawName = process.argv[2] || process.env.BOOTSTRAP_ADMIN_NAME || "Admin";
  const parsedName = MinecraftNameSchema.safeParse(rawName);
  if (!parsedName.success) {
    console.error(`Invalid Minecraft name "${rawName}": ${parsedName.error.issues[0]?.message}`);
    process.exit(1);
  }

  const redis = getRedis();
  const { member, token } = await createMember(
    redis,
    {
      minecraftName: parsedName.data,
      role: "admin",
      canHost: true,
    },
    {
      tokenOverride: process.env.BOOTSTRAP_ADMIN_TOKEN?.trim() || undefined,
    }
  );

  console.log("\nSharedCraft Admin Account Created (save this token — it is only shown once):\n");
  console.log(`  Member ID     : ${member.id}`);
  console.log(`  Minecraft Name: ${member.minecraftName}`);
  console.log(`  Role          : ${member.role}`);
  console.log(`  Can Host      : ${member.canHost}`);
  console.log(`  Admin Token   : ${token}\n`);
}

main().catch((err) => {
  console.error("Failed to seed admin:", err);
  process.exit(1);
});
