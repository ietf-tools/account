import type { FastifyReply } from 'fastify'

/**
 * In-memory rate limiting for the backend's own routes.
 *
 * Nothing in front of this app throttles what a single account, address or IP can
 * ask for, and several routes turn one request into something expensive or
 * outward-facing: an email to an arbitrary address, a password check against
 * Datatracker, an image re-encode. Each of those takes from a limiter here first.
 *
 * A limiter is a set of windows over one key ("5 an hour AND 10 a day"), kept as a
 * sliding log of timestamps — the maxima are small, so the log is too. State lives
 * in this process: it resets on restart and is per-instance, which is right for
 * the single-replica deployment (k8s/account-backend.yaml). Running more than one
 * replica multiplies every limit by the replica count; move this to a shared store
 * (Redis) before scaling out, the same caveat as the session store in index.ts.
 */

/** One window: at most `max` takes per `windowMs`. */
export interface Limit {
  max: number
  windowMs: number
}

/** The outcome of a take: allowed, or how long until the blocking window frees up. */
export interface LimitResult {
  ok: boolean
  retryAfterSeconds: number
}

export interface RateLimiter {
  /** Count one use against `key` if every window allows it. */
  take(key: string): LimitResult
}

export const MINUTE = 60 * 1000
export const HOUR = 60 * MINUTE
export const DAY = 24 * HOUR

const SWEEP_INTERVAL_MS = 10 * MINUTE

export function createRateLimiter(limits: Limit[]): RateLimiter {
  const longest = Math.max(...limits.map((limit) => limit.windowMs))
  const log = new Map<string, number[]>()

  // Drop keys whose every entry has aged out, so the map tracks active keys only.
  // unref'd: this timer must never be what keeps the process alive.
  setInterval(() => {
    const cutoff = Date.now() - longest
    for (const [key, stamps] of log) {
      if (!stamps.length || stamps[stamps.length - 1] <= cutoff) {
        log.delete(key)
      }
    }
  }, SWEEP_INTERVAL_MS).unref()

  return {
    take(key: string): LimitResult {
      const now = Date.now()
      const stamps = (log.get(key) ?? []).filter((stamp) => stamp > now - longest)

      let retryAfterMs = 0
      for (const limit of limits) {
        const inWindow = stamps.filter((stamp) => stamp > now - limit.windowMs)
        if (inWindow.length >= limit.max) {
          // Free again once the oldest use in this window leaves it.
          retryAfterMs = Math.max(retryAfterMs, inWindow[0] + limit.windowMs - now)
        }
      }
      if (retryAfterMs > 0) {
        log.set(key, stamps)
        return { ok: false, retryAfterSeconds: Math.ceil(retryAfterMs / 1000) }
      }

      stamps.push(now)
      log.set(key, stamps)
      return { ok: true, retryAfterSeconds: 0 }
    }
  }
}

// "about 5 minutes" / "about 2 hours", for the message a person reads.
export function retryAfterText(seconds: number): string {
  const minutes = Math.ceil(seconds / 60)
  if (minutes < 60) {
    return `about ${minutes} minute${minutes === 1 ? '' : 's'}`
  }
  const hours = Math.ceil(minutes / 60)
  return `about ${hours} hour${hours === 1 ? '' : 's'}`
}

// Answer 429 with a Retry-After header. The body carries the message under both
// `error` (what the SPA reads first) and `message`.
export function replyRateLimited(reply: FastifyReply, result: LimitResult, what: string): FastifyReply {
  const message = `${what} Please try again in ${retryAfterText(result.retryAfterSeconds)}.`
  return reply
    .code(429)
    .header('retry-after', String(result.retryAfterSeconds))
    .send({ error: message, message })
}
