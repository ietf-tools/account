import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'

import {
  resolveSessionUser,
  findUserByEmail,
  getUser,
  patchUser,
  clientFromRequest,
  AuthentikError
} from '../lib/authentik.ts'
import type { AuthentikUser } from '../lib/authentik.ts'
import { gravatarUrl, isGravatarUrl } from '../lib/gravatar.ts'
import {
  signVerificationToken,
  verifyVerificationToken,
  PURPOSE_EMAIL_CHANGE
} from '../lib/token.ts'
import { sendEmailChangeVerification } from '../lib/mailer.ts'
import type { TokenClaims } from '../lib/token.ts'
import { blockedEmailDomain } from '../lib/email-domains.ts'
import {
  takeAccountMailQuota,
  takeRecipientMailQuota,
  mailHoldUntil,
  mailHoldMessage
} from '../lib/mail-limits.ts'
import { replyRateLimited } from '../lib/rate-limit.ts'
import { errorMessage, replyError } from '../lib/errors.ts'
import { config } from '../lib/config.ts'

/**
 * Verified email change — a backend-only feature (like migration / passwordless):
 * it needs the admin API token to change a user's email + username, which can't
 * run browser-direct. Doing it here also sidesteps authentik's Email-stage
 * limitations for self-service flows (no pending user, no send-to-new-address).
 *
 * Two steps, both pre-fetch-safe (a bare GET never mutates — the confirm is an
 * explicit POST the SPA makes, and the SPA needs JS to make it):
 *   1. POST /            — the signed-in user requests a change. We stash the new
 *      address on the user's `attributes.pending_email` and email a signed,
 *      time-limited confirmation link to the NEW address.
 *   2. POST /verify      — the link opens verify-email-change.vue, which posts the
 *      token back here on an explicit click. We validate it, confirm the pending
 *      address still matches (single-use), then write email + username together
 *      (kept identical) and clear the pending marker.
 *
 * Step 1 doesn't reveal which addresses have accounts: one already on another
 * account is answered exactly like a free one — stashed as pending, "sent" — but no
 * link is mailed, so it can never be confirmed (and step 2 re-checks regardless).
 * The mail goes out off the response path for the same reason: waiting on SMTP
 * only for a free address would make a taken one answer measurably faster. The
 * cost is that a failed send is only logged; the user sees the usual "check your
 * inbox" and can ask again.
 *
 * Step 1 mails an address of the caller's choosing, so it is bounded three ways
 * (lib/mail-limits.ts): the account must be past the new-account hold, it has a
 * quota of requests, and the recipient mailbox has one too. The first two are
 * about the caller and are reported; the recipient's is not — like an address in
 * use it answers "sent" and mails nothing, since saying otherwise would tell the
 * caller that someone else has been mailing that address.
 *
 * We never trust a pk from the browser: the initiating caller is resolved from
 * their authentik session cookie. The confirmation step is authorised by the
 * signed token instead (so the link works even on another device).
 */

/** Step 1's body: the address to move the account to. */
interface RequestBody {
  email?: string
}

/** Step 2's body: the signed token from the confirmation link. */
interface VerifyBody {
  token?: unknown
}

export default async function emailChangeRoutes(app: FastifyInstance) {
  const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
  const TTL_SECONDS = 60 * 60 // 1 hour
  const TTL_TEXT = '1 hour'

  // Resolve the acting user from their authentik session cookie, or reply 401.
  async function requireCaller(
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
      reply.unauthorized('You must be signed in to change your email address')
      return null
    }
    return user
  }

  // Step 1: request a change — stash the pending address and email a link to it.
  app.post<{ Body: RequestBody }>('/', async (request, reply) => {
    const user = await requireCaller(request, reply)
    if (!user) {
      return
    }
    const client = clientFromRequest(request)
    const email = String(request.body?.email ?? '').trim().toLowerCase()

    if (!EMAIL_RE.test(email)) {
      return reply.badRequest('Please enter a valid email address.')
    }
    if (email === String(user.email ?? '').toLowerCase()) {
      return reply.badRequest('That is already your email address.')
    }
    // The same domains sign-up refuses (see lib/email-domains.ts). Without this the
    // block on registration is a formality: sign up with a personal address, then
    // move the account onto a blocked one from here.
    const blocked = blockedEmailDomain(email)
    if (blocked) {
      return reply.badRequest(
        `Addresses at ${blocked} cannot be used for an IETF account. ` +
          'Please use a personal address you will keep long-term.'
      )
    }

    let inUse = false
    try {
      const full = await getUser(user.pk, client)
      const heldUntil = mailHoldUntil(full)
      if (heldUntil) {
        return replyError(reply, 403, mailHoldMessage(heldUntil, 'change their email address'))
      }
      const quota = takeAccountMailQuota(user.pk)
      if (!quota.ok) {
        request.log.warn({ pk: user.pk }, 'email-change: account mail quota exceeded')
        return replyRateLimited(reply, quota, 'You have requested too many confirmation emails.')
      }

      // Not reported — see the header.
      const existing = await findUserByEmail(email)
      inUse = Boolean(existing && String(existing.pk) !== String(user.pk))

      // Stash the desired address on the user (attributes is replaced wholesale on
      // PATCH, so read the full object and merge — see patchUser's note).
      const attributes = { ...full.attributes, pending_email: email }
      await patchUser(user.pk, { attributes }, client)
    } catch (err) {
      if (err instanceof AuthentikError) {
        return reply.code(err.status ?? 502).send({ error: err.message })
      }
      throw err
    }

    if (inUse) {
      request.log.info({ pk: user.pk }, 'email-change: address in use, verification not sent')
    } else if (!takeRecipientMailQuota(PURPOSE_EMAIL_CHANGE, email).ok) {
      // Not reported either — see the header. An earlier link to this address is
      // still good as long as the pending marker names it.
      request.log.warn({ pk: user.pk }, 'email-change: recipient mail quota exceeded, not sent')
    } else {
      const token = signVerificationToken({
        purpose: PURPOSE_EMAIL_CHANGE,
        pk: user.pk,
        email,
        ttlSeconds: TTL_SECONDS
      })
      const url = `${config.publicAppUrl}/verify-email-change?token=${encodeURIComponent(token)}`
      // Not awaited — see the header.
      sendEmailChangeVerification({ to: email, url, expiresText: TTL_TEXT })
        .then(() => {
          request.log.info({ pk: user.pk }, 'email-change: verification sent')
        })
        .catch((err: unknown) => {
          request.log.error(
            { pk: user.pk, err: errorMessage(err) },
            'email-change: could not send verification'
          )
        })
    }
    return { sent: true, email }
  })

  // Step 2: confirm — apply the change if the token is valid and still pending.
  app.post<{ Body: VerifyBody }>('/verify', async (request, reply) => {
    let claims: TokenClaims | null = null
    try {
      claims = verifyVerificationToken(request.body?.token, PURPOSE_EMAIL_CHANGE)
    } catch {
      return reply.badRequest('This confirmation link is invalid or has expired.')
    }
    const client = clientFromRequest(request)

    try {
      const full = await getUser(claims.pk, client)
      if (!full) {
        return reply.badRequest('This confirmation link is no longer valid.')
      }
      // Single-use / stale guard: the pending address must still match the token.
      // Once applied (or superseded by a newer request), it won't — so a replay
      // of an old link can't re-trigger or revert a change.
      if (String(full.attributes?.pending_email ?? '').toLowerCase() !== claims.email.toLowerCase()) {
        return reply.badRequest('This confirmation link has already been used or is no longer valid.')
      }
      // Re-read the blocked-domain list rather than trusting that the request step
      // passed it: BLOCKED_EMAIL_DOMAINS can gain a domain (and the backend restart
      // that applies it can happen) while a link sits unopened in an inbox.
      const blocked = blockedEmailDomain(claims.email)
      if (blocked) {
        return reply.badRequest(
          `Addresses at ${blocked} cannot be used for an IETF account. ` +
            'Please use a personal address you will keep long-term.'
        )
      }
      // Re-check the address didn't get taken between request and confirm.
      const existing = await findUserByEmail(claims.email)
      if (existing && String(existing.pk) !== String(claims.pk)) {
        return reply.conflict('That email address is now in use by another account.')
      }

      const attributes = { ...full.attributes }
      delete attributes.pending_email
      // Gravatar mode stores a URL hashing the address (routes/avatar.ts), so it has
      // to follow the address — otherwise the avatar keeps resolving against the old
      // one. Uploads and generated initials are address-independent; leave them be.
      if (isGravatarUrl(attributes.avatar)) {
        attributes.avatar = gravatarUrl(claims.email)
      }
      // Write email and username together, kept identical (safe: providers derive
      // the OAuth `sub` from the hashed user ID, unaffected by a username change).
      await patchUser(
        claims.pk,
        { email: claims.email, username: claims.email, attributes },
        client
      )

      request.log.info({ pk: claims.pk }, 'email-change: applied')
      return { changed: true, email: claims.email }
    } catch (err) {
      if (err instanceof AuthentikError) {
        return reply.code(err.status ?? 502).send({ error: err.message })
      }
      throw err
    }
  })
}
