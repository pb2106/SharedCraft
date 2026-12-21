import { Redis } from "@upstash/redis";

export const REDIS_KEYS = {
  LOCK: "sharedcraft:lock",
  EPOCH: "sharedcraft:epoch",
  HISTORY: "sharedcraft:history",
  MEMBERS: "sharedcraft:members",
  TOKEN_INDEX: "sharedcraft:token_index",
  SETTINGS: "sharedcraft:settings",
  DRIVE_CONFIG: "sharedcraft:drive:config",
  DRIVE_OAUTH_STATE_PREFIX: "sharedcraft:drive:oauth_state:",
  TICKET_PREFIX: "sharedcraft:ticket:",
  SESSION_STATE: "sharedcraft:session_state",
  WEB_SESSION_PREFIX: "sharedcraft:web_session:",
  PROGRESS: "sharedcraft:progress",
} as const;

export interface RedisAdapter {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, options?: { px?: number }): Promise<string | null>;
  del(key: string): Promise<number>;
  lindex(key: string, index: number): Promise<string | null>;
  lrange(key: string, start: number, stop: number): Promise<string[]>;
  ltrim(key: string, start: number, stop: number): Promise<string>;
  hget(key: string, field: string): Promise<string | null>;
  hset(key: string, field: string, value: string): Promise<number>;
  hdel(key: string, field: string): Promise<number>;
  hgetall(key: string): Promise<Record<string, string> | null>;
  hlen(key: string): Promise<number>;
  eval<T = unknown>(script: string, keys: string[], args: (string | number)[]): Promise<T>;
}

/**
 * Normalizes values that Upstash Redis might auto-deserialize into JSON strings.
 */
function toStringOrNull(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return value;
  return JSON.stringify(value);
}

export function createUpstashAdapter(client: Redis): RedisAdapter {
  return {
    async get(key) {
      return toStringOrNull(await client.get(key));
    },
    async set(key, value, options) {
      const res = options?.px
        ? await client.set(key, value, { px: options.px })
        : await client.set(key, value);
      return res === null ? null : String(res);
    },
    async del(key) {
      return await client.del(key);
    },
    async lindex(key, index) {
      return toStringOrNull(await client.lindex(key, index));
    },
    async lrange(key, start, stop) {
      const items = await client.lrange<unknown>(key, start, stop);
      return items.map((item) => toStringOrNull(item)).filter((v): v is string => v !== null);
    },
    async ltrim(key, start, stop) {
      return String(await client.ltrim(key, start, stop));
    },
    async hget(key, field) {
      return toStringOrNull(await client.hget(key, field));
    },
    async hset(key, field, value) {
      return await client.hset(key, { [field]: value });
    },
    async hdel(key, field) {
      return await client.hdel(key, field);
    },
    async hgetall(key) {
      const raw = await client.hgetall<Record<string, unknown>>(key);
      if (!raw) return null;
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(raw)) {
        const s = toStringOrNull(v);
        if (s !== null) out[k] = s;
      }
      return out;
    },
    async hlen(key) {
      return await client.hlen(key);
    },
    async eval<T = unknown>(script: string, keys: string[], args: (string | number)[]) {
      return (await client.eval(script, keys, args)) as T;
    },
  };
}

let cachedUpstashClient: Redis | null = null;
let cachedAdapter: RedisAdapter | null = null;

export function getUpstashClient(): Redis {
  if (!cachedUpstashClient) {
    cachedUpstashClient = Redis.fromEnv();
  }
  return cachedUpstashClient;
}

export function getRedis(): RedisAdapter {
  if (!cachedAdapter) {
    cachedAdapter = createUpstashAdapter(getUpstashClient());
  }
  return cachedAdapter;
}

export function parseJsonValue<T>(raw: unknown): T | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "string") {
    return JSON.parse(raw) as T;
  }
  return raw as T;
}
