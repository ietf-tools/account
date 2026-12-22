import { isIP } from 'node:net'

import type { FastifyRequest } from 'fastify'

import { config } from './config.ts'

/**
 * The acting browser's IP address — what rate limits are keyed on, what a captcha
 * is verified against, and what is forwarded to authentik (lib/authentik.ts).
 *
 * `request.ip` is NOT that in production. The backend runs with `trustProxy: true`
 * (index.ts), under which Fastify takes the *leftmost* X-Forwarded-For entry, and
 * Cloudflare appends the real client to whatever X-Forwarded-For the client sent —
 * so the leftmost entry is whatever the client chose to put there. A limit keyed
 * on it is bypassed by sending a different header each time.
 *
 * The edge sets one header of its own that a client cannot supply through it
 * (Cloudflare overwrites `CF-Connecting-IP`), named by CLIENT_IP_HEADER. That is
 * trusted when present and a valid address; otherwise this falls back to
 * `request.ip`, which is the socket peer in dev.
 *
 * This only holds while the backend is reachable through the edge alone: anything
 * that can reach it directly can send the header itself.
 */
export function clientIp(request: FastifyRequest): string {
  if (config.clientIpHeader) {
    const raw = request.headers[config.clientIpHeader]
    const value = (Array.isArray(raw) ? raw[0] : raw)?.trim()
    if (value && isIP(value)) {
      return value
    }
  }
  return request.ip
}
