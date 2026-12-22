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
import {
  signVerificationToken,
  verifyVerificationToken,
  PURPOSE_RECOVERY_EMAIL
} from '../lib/token.ts'
import type { TokenClaims } from '../lib/token.ts'
import { sendRecoveryEmailVerification } from '../lib/mailer.ts'
import {
  RECOVERY_EMAILS_KEY,
  normalizeRecoveryEmail as normalize,
  storedRecoveryEmails,
  hasRecoveryEmail as hasAddress,
  readableRecoveryEmails,
  PENDING_RECOVERY_EMAIL_KEY,
  pendingRecoveryEmail,
  pendingRecoveryEmailAddress,
  livePendingRecoveryEmail
} from '../lib/recovery-emails.ts'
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
 * The caller's recovery email addresses (`attributes.recovery_emails`, seeded to
 * `[]` on enrollment — see authentik/ietf-flows/ietf-enrollment-account-defaults.yaml):
 * list them, add one (verified), and remove one.
 *
 * Exists for the same reason as routes/datatracker.ts: the browser cannot see user
 * attributes at all (authentik's self serializer at /core/users/me/ omits
 * `attributes`), let alone write them — both need the admin token. The caller is
 * resolved from their own authentik session cookie, never from anything the browser
 * sends, so these can only ever read or change the caller's own list.
 *
 * ── Adding is verified, in two steps ───────────────────────────────────────────
 * Modelled on routes/email-change.ts, and both steps are pre-fetch-safe (a bare GET
 * never mutates — the confirm is an explicit POST the SPA makes, and the SPA needs
 * JS to make it):
 *   1. POST /        — the signed-in user proposes an address. We stash it on
 *      `attributes.pending_recovery_email` and email a signed, time-limited
 *      confirmation link to THAT address.
 *   2. POST /verify  — the link opens verify-recovery-email.vue, which posts the
 *      token back on an explicit click. We validate it, confirm the pending address
 *      still matches (single-use), then append it to the list.
 *
 * The address is only ever added by step 2, so an address nobody can read mail at
 * can never end up on the list — which matters, because this list is what gets
 * someone back into an account.
 *
 * ── Step 1 doesn't reveal which addresses have accounts ────────────────────────
 * An address already on another account can't be added, but step 1 answers it
 * exactly as it answers a free one: it is stashed as pending (and so shown as
 * awaiting confirmation) but no link is mailed, so it can never be confirmed and
 * simply stops being shown when the pending marker expires. The mail is sent off
 * the response path for the same reason — waiting on SMTP only for a free address
 * would make a taken one answer measurably faster. The cost is that a failed send
 * is only logged; the user sees the usual "check your inbox" and can ask again.
 *
 * ── Step 1 is rate limited ─────────────────────────────────────────────────────
 * It mails an address of the caller's choosing, and MAX_ADDRESSES is no bound on
 * that — it counts confirmed addresses, and a proposal never becomes one unless
 * its recipient agrees. So the same three limits as routes/email-change.ts apply
 * (lib/mail-limits.ts; the account quota is shared between the two routes): the
 * new-account hold and the account's quota are reported, the recipient mailbox's
 * quota is not — it answers "sent" and mails nothing, like an address in use.
 */

/** Step 1's body: the address being proposed. */
interface RequestBody {
  email?: string
}

/** Step 2's body: the signed token from the confirmation link. */
interface VerifyBody {
  token?: unknown
}

export default async function recoveryEmailsRoutes(app: FastifyInstance) {
  const ATTRIBUTE_KEY = RECOVERY_EMAILS_KEY
  const PENDING_KEY = PENDING_RECOVERY_EMAIL_KEY
  const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
  const TTL_SECONDS = 60 * 60 // 1 hour
  const TTL_TEXT = '1 hour'
  // `attributes` is a JSON blob on the user and each add sends mail to an arbitrary
  // address, so the list is capped. Reported by GET so the UI states the limit
  // rather than only discovering it as an error.
  const MAX_ADDRESSES = 5

  // How an entry is read, and how addresses are compared, is shared with the
  // account-recovery flow — see lib/recovery-emails.ts for why.
  const storedList = storedRecoveryEmails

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
      reply.unauthorized('You must be signed in to manage your recovery emails')
      return null
    }
    return user
  }

  app.get('/', async (request, reply) => {
    const user = await requireCaller(request, reply)
    if (!user) {
      return
    }
    try {
      const full = await getUser(user.pk, clientFromRequest(request))
      return {
        emails: readableRecoveryEmails(storedList(full)),
        max: MAX_ADDRESSES,
        // Surfaced so the page can say an address is awaiting confirmation instead
        // of looking like the request vanished — until its link would have expired.
        pending: livePendingRecoveryEmail(full)
      }
    } catch (err) {
      if (err instanceof AuthentikError) {
        return reply.code(err.status ?? 502).send({ error: err.message })
      }
      throw err
    }
  })

  // Step 1: propose an address — stash it as pending and email a link to it.
  // Nothing is added to the list here.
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
      return reply.badRequest('That is already your primary email address.')
    }
    // A recovery address is what gets someone back into an account, so it has to be
    // a mailbox that outlives their association with an organisation — which is
    // exactly what a blocked domain isn't (see lib/email-domains.ts).
    const blocked = blockedEmailDomain(email)
    if (blocked) {
      return reply.badRequest(
        `Addresses at ${blocked} cannot be used as a recovery email address. ` +
          'Please use a personal address you will keep long-term.'
      )
    }

    let inUse = false
    try {
      const full = await getUser(user.pk, client)
      const heldUntil = mailHoldUntil(full)
      if (heldUntil) {
        return replyError(reply, 403, mailHoldMessage(heldUntil, 'add a recovery email address'))
      }
      // Refusals that are about the caller's own list come before the quota, so a
      // request that was never going to send mail doesn't use any of it up.
      const stored = storedList(full)
      if (hasAddress(stored, email)) {
        return reply.conflict('That address is already one of your recovery emails.')
      }
      if (stored.length >= MAX_ADDRESSES) {
        return reply.badRequest(
          `You can have up to ${MAX_ADDRESSES} recovery email addresses. Remove one first.`
        )
      }
      const quota = takeAccountMailQuota(user.pk)
      if (!quota.ok) {
        request.log.warn({ pk: user.pk }, 'recovery-emails: account mail quota exceeded')
        return replyRateLimited(reply, quota, 'You have requested too many confirmation emails.')
      }

      // Recovery addresses are how an account is identified when its owner has lost
      // the primary address, so two accounts must not answer to the same one. Same
      // conflict rule as routes/email-change.ts, for the same reason — and, like it,
      // not reported: see "doesn't reveal" in the header.
      const existing = await findUserByEmail(email)
      inUse = Boolean(existing && String(existing.pk) !== String(user.pk))

      // Stash the proposed address (attributes is replaced wholesale on PATCH, so
      // read the full object and merge — see patchUser's note). One pending address
      // at a time: proposing another supersedes the first, which is also what makes
      // the confirmation single-use. The marker expires with the link, so it stops
      // being shown once it can no longer be confirmed.
      const attributes = {
        ...full.attributes,
        [PENDING_KEY]: pendingRecoveryEmail(email, TTL_SECONDS)
      }
      await patchUser(user.pk, { attributes }, client)
    } catch (err) {
      if (err instanceof AuthentikError) {
        return reply.code(err.status ?? 502).send({ error: err.message })
      }
      throw err
    }

    if (inUse) {
      request.log.info({ pk: user.pk }, 'recovery-emails: address in use, verification not sent')
    } else if (!takeRecipientMailQuota(PURPOSE_RECOVERY_EMAIL, email).ok) {
      // Not reported either — see "rate limited" in the header. An earlier link to
      // this address is still good as long as the pending marker names it.
      request.log.warn({ pk: user.pk }, 'recovery-emails: recipient mail quota exceeded, not sent')
    } else {
      const token = signVerificationToken({
        purpose: PURPOSE_RECOVERY_EMAIL,
        pk: user.pk,
        email,
        ttlSeconds: TTL_SECONDS
      })
      const url = `${config.publicAppUrl}/verify-recovery-email?token=${encodeURIComponent(token)}`
      // Not awaited — see "doesn't reveal" in the header.
      sendRecoveryEmailVerification({
        to: email,
        account: user.email || user.username,
        url,
        expiresText: TTL_TEXT
      })
        .then(() => {
          request.log.info({ pk: user.pk }, 'recovery-emails: verification sent')
        })
        .catch((err: unknown) => {
          request.log.error(
            { pk: user.pk, err: errorMessage(err) },
            'recovery-emails: could not send verification'
          )
        })
    }
    return { sent: true, email }
  })

  // Step 2: confirm — add the address if the token is valid and still pending.
  // No session needed: the token authorises it, so the link works on any device
  // (the whole point is that it was opened at the address being proved).
  app.post<{ Body: VerifyBody }>('/verify', async (request, reply) => {
    let claims: TokenClaims | null = null
    try {
      claims = verifyVerificationToken(request.body?.token, PURPOSE_RECOVERY_EMAIL)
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
      // Once applied (or superseded by a newer request), it won't — so replaying an
      // old link can't re-add an address that has since been removed.
      // The token's own expiry is what bounds the link, so the marker's isn't checked.
      if (String(pendingRecoveryEmailAddress(full) ?? '').toLowerCase() !== claims.email.toLowerCase()) {
        return reply.badRequest('This confirmation link has already been used or is no longer valid.')
      }
      // Everything the request step refused has to be refused here too: an hour can
      // pass before the link is opened, and the account can have moved underneath
      // it. These are re-read, never taken from the token.
      //
      // Re-read the blocked-domain list rather than trusting that the request step
      // passed it: BLOCKED_EMAIL_DOMAINS can gain a domain (and the backend restart
      // that applies it can happen) while a link sits unopened in an inbox.
      const blocked = blockedEmailDomain(claims.email)
      if (blocked) {
        return reply.badRequest(
          `Addresses at ${blocked} cannot be used as a recovery email address. ` +
            'Please use a personal address you will keep long-term.'
        )
      }
      // Re-check the address didn't get claimed by another account meanwhile.
      const existing = await findUserByEmail(claims.email)
      if (existing && String(existing.pk) !== String(claims.pk)) {
        return reply.conflict('That email address is now in use by another account.')
      }
      // …or become this account's own primary address (the email-change flow can
      // move it there), which would make it a recovery address for itself.
      if (String(full.email ?? '').toLowerCase() === claims.email.toLowerCase()) {
        return reply.badRequest(
          'That is now your primary email address, so it cannot also be a recovery address.'
        )
      }

      const stored = storedList(full)
      const duplicate = hasAddress(stored, claims.email)
      // …or overflow the cap, if addresses were added by another route meanwhile.
      // The pending marker is deliberately left in place: free a slot and this same
      // link still works (while it lasts), rather than forcing a fresh request.
      if (!duplicate && stored.length >= MAX_ADDRESSES) {
        return reply.badRequest(
          `You already have ${MAX_ADDRESSES} recovery email addresses. ` +
            'Remove one and open this link again.'
        )
      }

      const attributes = { ...full.attributes }
      delete attributes[PENDING_KEY]
      // Tolerate a concurrent add of the same address: clearing the pending marker
      // is still the right outcome, and the result the caller sees is correct.
      attributes[ATTRIBUTE_KEY] = duplicate ? stored : [...stored, claims.email]
      await patchUser(claims.pk, { attributes }, client)

      request.log.info({ pk: claims.pk }, 'recovery-emails: address added')
      return { added: true, email: claims.email }
    } catch (err) {
      if (err instanceof AuthentikError) {
        return reply.code(err.status ?? 502).send({ error: err.message })
      }
      throw err
    }
  })

  // Drop one address from the list. The address is matched case-insensitively
  // (addresses are compared, not identified by index — the browser's copy of the
  // list can be stale, and removing "the third one" would then remove the wrong one).
  app.delete<{ Params: { email?: string } }>('/:email', async (request, reply) => {
    const user = await requireCaller(request, reply)
    if (!user) {
      return
    }
    const target = String(request.params.email ?? '').trim().toLowerCase()
    if (!target) {
      return reply.badRequest('No address given.')
    }

    const client = clientFromRequest(request)
    try {
      const full = await getUser(user.pk, client)
      const stored = storedList(full)
      // Filter the *stored* entries, not the normalized ones, so the shape of every
      // address we keep survives untouched. Entries we can't read are kept too —
      // this endpoint removes one address, it isn't a cleanup pass.
      const kept = stored.filter((entry) => {
        const parsed = normalize(entry)
        return !parsed || parsed.email.toLowerCase() !== target
      })
      if (kept.length === stored.length) {
        return reply.notFound('That address is not on your recovery list.')
      }

      // authentik REPLACES `attributes` wholesale on PATCH (it's a JSON field, not
      // deep-merged), so send the full object back with only this key changed —
      // see patchUser's note.
      const attributes = { ...full.attributes, [ATTRIBUTE_KEY]: kept }
      await patchUser(user.pk, { attributes }, client)

      request.log.info({ pk: user.pk, remaining: kept.length }, 'recovery-emails: address removed')
      return { emails: readableRecoveryEmails(kept) }
    } catch (err) {
      if (err instanceof AuthentikError) {
        return reply.code(err.status ?? 502).send({ error: err.message })
      }
      throw err
    }
  })
}
