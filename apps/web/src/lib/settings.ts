import {
  DEFAULT_CHECKPOINT_INTERVAL_SEC,
  SettingsSchema,
  type Settings,
} from "@sharedcraft/shared";
import { REDIS_KEYS, parseJsonValue, type RedisAdapter } from "./redis";

export const DEFAULT_SETTINGS: Settings = {
  mcVersion: "1.21.4",
  serverType: "vanilla",
  serverProperties: {},
  mods: [],
  whitelist: [],
  checkpointIntervalSec: DEFAULT_CHECKPOINT_INTERVAL_SEC,
};

export async function getSettings(redis: RedisAdapter): Promise<Settings> {
  const raw = await redis.get(REDIS_KEYS.SETTINGS);
  const parsedObj = parseJsonValue<unknown>(raw);
  if (!parsedObj) return { ...DEFAULT_SETTINGS };
  const validated = SettingsSchema.safeParse(parsedObj);
  return validated.success ? validated.data : { ...DEFAULT_SETTINGS };
}

export async function saveSettings(redis: RedisAdapter, settings: Settings): Promise<Settings> {
  const validated = SettingsSchema.parse(settings);
  await redis.set(REDIS_KEYS.SETTINGS, JSON.stringify(validated));
  return validated;
}
