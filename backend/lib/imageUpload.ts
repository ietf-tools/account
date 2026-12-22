import { createHash } from 'node:crypto'

import type { FastifyReply, FastifyRequest } from 'fastify'

import { resolveSessionUser, clientFromRequest, AuthentikError } from './authentik.ts'
import type { AuthentikUser } from './authentik.ts'
import { createRateLimiter, replyRateLimited, HOUR, DAY } from './rate-limit.ts'

/**
 * Shared helpers for the image-upload routes (avatar + portrait). They differ in
 * how they process the image (square-crop vs aspect-preserving) and where they
 * store the URL, but parse/validate/identify the same way.
 */

// Input image types we accept from the browser. sharp can decode all of these;
// the routes always re-encode to WebP. GIF is deliberately excluded — we don't
// want animated images uploaded (and the routes flatten anything animated anyway).
export const ALLOWED_INPUT = new Set(['image/png', 'image/jpeg', 'image/webp'])

// Pull the mime type and raw bytes out of a `data:<mime>;base64,<data>` URI.
// Returns null if it isn't a base64 data URI.
export function parseDataUri(value: unknown): { mime: string; buffer: Buffer } | null {
  const match = typeof value === 'string' && value.match(/^data:([^;,]+);base64,(.+)$/s)
  if (!match) {
    return null
  }
  return { mime: match[1].toLowerCase(), buffer: Buffer.from(match[2], 'base64') }
}

// Short content hash used in object keys so each distinct image gets a unique,
// immutably-cacheable URL.
export function shortHash(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex').slice(0, 16)
}

// Resolve the acting user from their authentik session cookie, or reply 401.
// We never trust a pk from the browser — only the one authentik derives from its
// cookie. Returns the authentik user object on success, or null (reply sent).
export async function requireUser(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<AuthentikUser | null> {
  let user: AuthentikUser | null = null
  try {
    user = await resolveSessionUser(request.headers.cookie, clientFromRequest(request))
  } catch (err) {
    if (err instanceof AuthentikError) {
      reply.code(err.status ?? 502).send({ error: err.message })
      return null
    }
    throw err
  }
  if (!user) {
    // Diagnostic: distinguish "the browser never sent authentik's session cookie
    // to us" (a cookie-path / reverse-proxy problem) from "the cookie reached us
    // but authentik resolved it to the anonymous user" (an expired/invalid
    // session). Logged at warn so it's visible without debug logging.
    const cookie = request.headers.cookie || ''
    request.log.warn(
      {
        hasCookie: Boolean(cookie),
        hasAuthentikSession: cookie.includes('authentik_session')
      },
      'avatar/portrait: no authenticated authentik session resolved'
    )
    reply.unauthorized('You must be signed in to change your picture')
    return null
  }
  request.log.info({ pk: user.pk, username: user.username }, 'avatar/portrait: acting user resolved')
  return user
}

// Every picture change decodes and re-encodes an image of up to 15 MB and writes
// an object to storage, so an account gets a budget for them — shared by the
// avatar and portrait routes, since it is the same work either way.
const uploadLimiter = createRateLimiter([
  { max: 10, windowMs: HOUR },
  { max: 30, windowMs: DAY }
])

// Count one picture change against the caller. False means a 429 has been sent.
export function allowPictureChange(
  request: FastifyRequest,
  reply: FastifyReply,
  user: AuthentikUser
): boolean {
  const result = uploadLimiter.take(String(user.pk))
  if (!result.ok) {
    request.log.warn({ pk: user.pk }, 'avatar/portrait: picture change limit exceeded')
    replyRateLimited(reply, result, 'You have changed your picture too many times.')
    return false
  }
  return true
}
