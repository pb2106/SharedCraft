/**
 * Atomic Lua scripts executed inside Redis.
 *
 * Invariants upheld:
 * - At most one host holds the lock.
 * - Every lock has a strictly increasing epoch; stale epochs cannot heartbeat, release, or commit.
 * - A commit succeeds only if the caller owns the current lock epoch AND parent == latest version.
 * - Versions are compared strictly by integer version number, never timestamp.
 */

export const LUA_JOIN = `
local raw = redis.call('GET', KEYS[1])
if raw then
  local cur = cjson.decode(raw)
  if cur.host ~= ARGV[1] then
    return {0, raw}
  end
end
local epoch = redis.call('INCR', KEYS[2])
local lock = cjson.encode({
  host = ARGV[1],
  hostName = ARGV[2],
  address = ARGV[3],
  epoch = epoch,
  acquiredAt = ARGV[5],
  lastHeartbeat = ARGV[5]
})
redis.call('SET', KEYS[1], lock, 'PX', tonumber(ARGV[4]))
return {1, lock}
`;

export const LUA_HEARTBEAT = `
local raw = redis.call('GET', KEYS[1])
if not raw then return 0 end
local cur = cjson.decode(raw)
if cur.host ~= ARGV[1] or tonumber(cur.epoch) ~= tonumber(ARGV[2]) then
  return 0
end
cur.lastHeartbeat = ARGV[4]
redis.call('SET', KEYS[1], cjson.encode(cur), 'PX', tonumber(ARGV[3]))
return 1
`;

export const LUA_RELEASE = `
local raw = redis.call('GET', KEYS[1])
if not raw then return 0 end
local cur = cjson.decode(raw)
if cur.host ~= ARGV[1] or tonumber(cur.epoch) ~= tonumber(ARGV[2]) then
  return 0
end
redis.call('DEL', KEYS[1])
return 1
`;

/**
 * Returns:
 *   > 0  : new committed version number
 *   -1   : lock missing, wrong host, or stale epoch
 *   -2   : parent version does not match latest version
 */
export const LUA_COMMIT = `
local raw = redis.call('GET', KEYS[1])
if not raw then return -1 end
local cur = cjson.decode(raw)
if cur.host ~= ARGV[1] or tonumber(cur.epoch) ~= tonumber(ARGV[2]) then
  return -1
end
local latest = redis.call('LINDEX', KEYS[2], 0)
local version = 0
if latest then
  version = tonumber(cjson.decode(latest).version)
end
if version ~= tonumber(ARGV[3]) then
  return -2
end
local entry = cjson.decode(ARGV[4])
entry.version = version + 1
redis.call('LPUSH', KEYS[2], cjson.encode(entry))
return entry.version
`;

/**
 * Atomically verifies host lock ownership + epoch, checks ticket existence & epoch match,
 * and deletes the ticket so it is strictly single-use.
 *
 * KEYS[1] = lockKey, KEYS[2] = ticketKey
 * ARGV[1] = hostMemberId, ARGV[2] = epoch
 * Returns:
 *   {1, ticketJson} on success
 *   {0, "LOCK_LOST"} if caller does not hold active lock/epoch
 *   {0, "INVALID_TICKET"} if ticket missing, expired, or bound to another epoch
 */
export const LUA_REDEEM_TICKET = `
local rawLock = redis.call('GET', KEYS[1])
if not rawLock then return {0, 'LOCK_LOST'} end
local lock = cjson.decode(rawLock)
if lock.host ~= ARGV[1] or tonumber(lock.epoch) ~= tonumber(ARGV[2]) then
  return {0, 'LOCK_LOST'}
end
local rawTicket = redis.call('GET', KEYS[2])
if not rawTicket then return {0, 'INVALID_TICKET'} end
redis.call('DEL', KEYS[2])
local ticket = cjson.decode(rawTicket)
if tonumber(ticket.epoch) ~= tonumber(ARGV[2]) then
  return {0, 'INVALID_TICKET'}
end
return {1, rawTicket}
`;

