// SPDX-License-Identifier: AGPL-3.0-only
/** Atomic Redis reader/writer lease for deploys (readers) and cleanup (writer). */
export interface GateRedis { eval(script: string, keys: number, ...args: string[]): Promise<unknown> }
const KEY = "ploydok:build-cleanup:gate"
const TTL = 60_000
export async function acquireGate(redis: GateRedis, mode: "reader" | "writer", token: string = crypto.randomUUID(), opts: { key?: string; ttlMs?: number } = {}): Promise<{ token: string; renew: (forMs?: number) => Promise<boolean>; release: () => Promise<void> } | null> {
  const key = opts.key ?? KEY
  const ttl = opts.ttlMs ?? TTL
  const acquire = "local k=KEYS[1]; local now=tonumber(ARGV[1]); local ttl=tonumber(ARGV[2]); local mode=ARGV[3]; local tok=ARGV[4]; local w=redis.call('hget',k,'w'); local ws=tonumber(redis.call('hget',k,'wu') or '0'); if w and ws<=now then redis.call('hdel',k,'w','wu'); w=nil end; for _,f in ipairs(redis.call('hkeys',k)) do if string.sub(f,1,2)=='r:' and tonumber(redis.call('hget',k,f))<=now then redis.call('hdel',k,f) end end; if mode=='writer' then if redis.call('hget',k,'w') or #redis.call('hkeys',k)>0 then return 0 end; redis.call('hmset',k,'w',tok,'wu',now+ttl); return 1 end; if redis.call('hget',k,'w') then return 0 end; redis.call('hset',k,'r:'..tok,now+ttl); return 1"
  const ok = Number(await redis.eval(acquire, 1, key, String(Date.now()), String(ttl), mode, token)) === 1
  if (!ok) return null
  // A renewal never shortens the lease: the heartbeat runs during longer ones.
  const renew = async (forMs = ttl) => Number(await redis.eval("local f=ARGV[1]=='writer' and 'wu' or 'r:'..ARGV[2]; if ARGV[1]=='writer' and redis.call('hget',KEYS[1],'w')~=ARGV[2] then return 0 end; local expiresAt=tonumber(redis.call('hget',KEYS[1],f) or '0'); if expiresAt<=tonumber(ARGV[3]) then return 0 end; redis.call('hset',KEYS[1],f,math.max(expiresAt,tonumber(ARGV[3])+tonumber(ARGV[4]))); return 1",1,key,mode,token,String(Date.now()),String(forMs)))===1
  const release = async () => { await redis.eval("if ARGV[1]=='writer' and redis.call('hget',KEYS[1],'w')==ARGV[2] then redis.call('hdel',KEYS[1],'w','wu') else redis.call('hdel',KEYS[1],'r:'..ARGV[2]) end",1,key,mode,token) }
  return { token, renew, release }
}

export type Fence = (forMs?: number) => Promise<void>

export class GateLostError extends Error {
  constructor() {
    super("build/cleanup gate lost")
    this.name = "GateLostError"
  }
}

/** The command may still run: the gate must expire, not be given back. */
export class StillRunningError extends Error {
  constructor(cause: Error) {
    super(cause.message, { cause })
    this.name = "StillRunningError"
  }
}

/**
 * Hold the gate for the whole task. Returns null, without running it, when the
 * other side holds the gate. The task calls `fence` right before it publishes
 * or deletes: it throws when the lease expired, for example after a Redis
 * outage, because the other side may have started. A command that cannot be
 * stopped passes the time it can take, so that the gate outlives this process.
 */
export async function withGate<T>(
  redis: GateRedis,
  mode: "reader" | "writer",
  task: (fence: Fence) => Promise<T>,
  opts: { key?: string; ttlMs?: number } = {}
): Promise<{ value: T } | null> {
  const gate = await acquireGate(redis, mode, crypto.randomUUID(), opts)
  if (!gate) return null
  let lost = false
  const fence: Fence = async (forMs) => {
    // Redis refuses to renew an expired lease, so a loss is final.
    if (!lost && !(await gate.renew(forMs))) lost = true
    if (lost) throw new GateLostError()
  }
  // Three tries before the lease expires. Redis being away is retried too.
  const heartbeat = setInterval(() => {
    void fence().catch(() => {})
  }, (opts.ttlMs ?? TTL) / 3)
  let stillRunning = false
  try {
    return { value: await task(fence) }
  } catch (error) {
    stillRunning = error instanceof StillRunningError
    throw error
  } finally {
    clearInterval(heartbeat)
    if (!stillRunning) await gate.release()
  }
}
