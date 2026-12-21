import type Redis from "ioredis";
import {
  LUA_COMMIT,
  LUA_HEARTBEAT,
  LUA_JOIN,
  LUA_REDEEM_TICKET,
  LUA_RELEASE,
  LUA_RESTORE_VERSION,
} from "./lua";
import type { RedisAdapter } from "./redis";

/**
 * Wraps an ioredis client so tests can execute the exact Lua scripts against a real Redis server.
 */
export function createIoRedisAdapter(client: Redis): RedisAdapter {
  return {
    async get(key) {
      return await client.get(key);
    },
    async set(key, value, options) {
      if (options?.px) {
        return await client.set(key, value, "PX", options.px);
      }
      return await client.set(key, value);
    },
    async del(key) {
      return await client.del(key);
    },
    async lindex(key, index) {
      return await client.lindex(key, index);
    },
    async lrange(key, start, stop) {
      return await client.lrange(key, start, stop);
    },
    async ltrim(key, start, stop) {
      return await client.ltrim(key, start, stop);
    },
    async hget(key, field) {
      return await client.hget(key, field);
    },
    async hset(key, field, value) {
      return await client.hset(key, field, value);
    },
    async hdel(key, field) {
      return await client.hdel(key, field);
    },
    async hgetall(key) {
      const res = await client.hgetall(key);
      return Object.keys(res).length === 0 ? null : res;
    },
    async hlen(key) {
      return await client.hlen(key);
    },
    async eval<T = unknown>(script: string, keys: string[], args: (string | number)[]) {
      return (await client.eval(script, keys.length, ...keys, ...args.map(String))) as T;
    },
  };
}

/**
 * Deterministic in-memory RedisAdapter with virtual clock TTL expiration for unit tests.
 */
export function createMemoryRedisAdapter(nowMs: () => number = () => Date.now()): RedisAdapter {
  const strings = new Map<string, { value: string; expiresAt: number | null }>();
  const lists = new Map<string, string[]>();
  const hashes = new Map<string, Map<string, string>>();

  function getStringSync(key: string): string | null {
    const entry = strings.get(key);
    if (!entry) return null;
    if (entry.expiresAt !== null && nowMs() >= entry.expiresAt) {
      strings.delete(key);
      return null;
    }
    return entry.value;
  }

  function setStringSync(key: string, value: string, px?: number): void {
    strings.set(key, {
      value,
      expiresAt: px !== undefined ? nowMs() + px : null,
    });
  }

  function incrSync(key: string): number {
    const cur = getStringSync(key);
    const next = (cur ? Number(cur) : 0) + 1;
    setStringSync(key, String(next));
    return next;
  }

  return {
    async get(key) {
      return getStringSync(key);
    },
    async set(key, value, options) {
      setStringSync(key, value, options?.px);
      return "OK";
    },
    async del(key) {
      const existed = strings.delete(key) || lists.delete(key) || hashes.delete(key);
      return existed ? 1 : 0;
    },
    async lindex(key, index) {
      const list = lists.get(key);
      if (!list) return null;
      return list[index] ?? null;
    },
    async lrange(key, start, stop) {
      const list = lists.get(key);
      if (!list || list.length === 0) return [];
      const len = list.length;
      const s = start < 0 ? Math.max(0, len + start) : start;
      const e = stop < 0 ? len + stop : Math.min(len - 1, stop);
      if (s > e || s >= len) return [];
      return list.slice(s, e + 1);
    },
    async ltrim(key, start, stop) {
      const list = lists.get(key);
      if (!list) return "OK";
      const len = list.length;
      const s = start < 0 ? Math.max(0, len + start) : start;
      const e = stop < 0 ? len + stop : Math.min(len - 1, stop);
      if (s > e || s >= len) {
        lists.delete(key);
      } else {
        lists.set(key, list.slice(s, e + 1));
      }
      return "OK";
    },
    async hget(key, field) {
      return hashes.get(key)?.get(field) ?? null;
    },
    async hset(key, field, value) {
      let map = hashes.get(key);
      if (!map) {
        map = new Map();
        hashes.set(key, map);
      }
      const isNew = !map.has(field);
      map.set(field, value);
      return isNew ? 1 : 0;
    },
    async hdel(key, field) {
      const map = hashes.get(key);
      if (!map) return 0;
      return map.delete(field) ? 1 : 0;
    },
    async hgetall(key) {
      const map = hashes.get(key);
      if (!map || map.size === 0) return null;
      return Object.fromEntries(map.entries());
    },
    async hlen(key) {
      return hashes.get(key)?.size ?? 0;
    },
    async eval<T = unknown>(script: string, keys: string[], args: (string | number)[]) {
      if (script === LUA_JOIN) {
        const [lockKey, epochKey] = keys;
        const [memberId, hostName, address, ttlMs, nowIso] = args;
        const raw = getStringSync(lockKey!);
        if (raw) {
          const cur = JSON.parse(raw) as { host: string };
          if (cur.host !== String(memberId)) {
            return [0, raw] as T;
          }
        }
        const epoch = incrSync(epochKey!);
        const lock = JSON.stringify({
          host: String(memberId),
          hostName: String(hostName),
          address: String(address),
          epoch,
          acquiredAt: String(nowIso),
          lastHeartbeat: String(nowIso),
        });
        setStringSync(lockKey!, lock, Number(ttlMs));
        return [1, lock] as T;
      }

      if (script === LUA_HEARTBEAT) {
        const [lockKey] = keys;
        const [memberId, epoch, ttlMs, nowIso] = args;
        const raw = getStringSync(lockKey!);
        if (!raw) return 0 as T;
        const cur = JSON.parse(raw) as { host: string; epoch: number; lastHeartbeat: string };
        if (cur.host !== String(memberId) || Number(cur.epoch) !== Number(epoch)) {
          return 0 as T;
        }
        cur.lastHeartbeat = String(nowIso);
        setStringSync(lockKey!, JSON.stringify(cur), Number(ttlMs));
        return 1 as T;
      }

      if (script === LUA_RELEASE) {
        const [lockKey] = keys;
        const [memberId, epoch] = args;
        const raw = getStringSync(lockKey!);
        if (!raw) return 0 as T;
        const cur = JSON.parse(raw) as { host: string; epoch: number };
        if (cur.host !== String(memberId) || Number(cur.epoch) !== Number(epoch)) {
          return 0 as T;
        }
        strings.delete(lockKey!);
        return 1 as T;
      }

      if (script === LUA_COMMIT) {
        const [lockKey, historyKey] = keys;
        const [memberId, epoch, parent, entryJson] = args;
        const raw = getStringSync(lockKey!);
        if (!raw) return -1 as T;
        const cur = JSON.parse(raw) as { host: string; epoch: number };
        if (cur.host !== String(memberId) || Number(cur.epoch) !== Number(epoch)) {
          return -1 as T;
        }
        const list = lists.get(historyKey!) ?? [];
        const latest = list[0];
        const version = latest ? Number((JSON.parse(latest) as { version: number }).version) : 0;
        if (version !== Number(parent)) {
          return -2 as T;
        }
        const entry = JSON.parse(String(entryJson)) as Record<string, unknown>;
        entry.version = version + 1;
        list.unshift(JSON.stringify(entry));
        lists.set(historyKey!, list);
        return (version + 1) as T;
      }

      if (script === LUA_REDEEM_TICKET) {
        const [lockKey, ticketKey] = keys;
        const [hostMemberId, epoch] = args;
        const rawLock = getStringSync(lockKey!);
        if (!rawLock) return [0, "LOCK_LOST"] as T;
        const lock = JSON.parse(rawLock) as { host: string; epoch: number };
        if (lock.host !== String(hostMemberId) || Number(lock.epoch) !== Number(epoch)) {
          return [0, "LOCK_LOST"] as T;
        }
        const rawTicket = getStringSync(ticketKey!);
        if (!rawTicket) return [0, "INVALID_TICKET"] as T;
        strings.delete(ticketKey!);
        const ticket = JSON.parse(rawTicket) as { epoch: number };
        if (Number(ticket.epoch) !== Number(epoch)) {
          return [0, "INVALID_TICKET"] as T;
        }
        return [1, rawTicket] as T;
      }

      if (script === LUA_RESTORE_VERSION) {
        const [lockKey, historyKey] = keys;
        const [targetVersion, adminId, adminName, nowIso] = args;
        if (getStringSync(lockKey!)) {
          return [0, "WORLD_LOCKED"] as T;
        }
        const list = lists.get(historyKey!) ?? [];
        if (list.length === 0) {
          return [0, "VERSION_NOT_FOUND"] as T;
        }
        const latest = JSON.parse(list[0]!) as { version: number };
        const targetRaw = list.find(
          (r) => Number((JSON.parse(r) as { version: number }).version) === Number(targetVersion)
        );
        if (!targetRaw) {
          return [0, "VERSION_NOT_FOUND"] as T;
        }
        const target = JSON.parse(targetRaw) as { fileId: string; sha256: string; size: number };
        const restored = JSON.stringify({
          version: Number(latest.version) + 1,
          fileId: target.fileId,
          sha256: target.sha256,
          size: target.size,
          host: String(adminId),
          hostName: String(adminName),
          time: String(nowIso),
        });
        list.unshift(restored);
        lists.set(historyKey!, list);
        return [1, restored] as T;
      }

      throw new Error("Unsupported Lua script in memory test adapter");
    },
  };
}
