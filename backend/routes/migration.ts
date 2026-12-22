import type { FastifyInstance } from 'fastify'

import {
  verifyDatatrackerCredentials,
  DatatrackerMigrationError
} from '../lib/datatracker-migration.ts'
import type { DatatrackerPerson } from '../lib/datatracker-migration.ts'
import { findUserByUsername, createUser, setUserPassword, AuthentikError } from '../lib/authentik.ts'
import type { AuthentikUser } from '../lib/authentik.ts'
import { clientIp } from '../lib/client-ip.ts'
import { replyError } from '../lib/errors.ts'
import { verifyCaptcha, CAPTCHA_FAILED_MESSAGE } from '../lib/captcha.ts'
import { createRateLimiter, replyRateLimited, MINUTE, DAY } from '../lib/rate-limit.ts'

/**
 * Legacy account migration — logic that deliberately lives in the backend.
 *
 * A user who existed in the old Datatracker system enters their old credentials.
 * We prove them against Datatracker's migration API (which needs an API key, and
 * a password sealed to Datatracker's public key — neither of which the browser
 * can hold), and on success mint the equivalent account in authentik using the
 * service-account API token. The user keeps the same password unless they choose
 * a new one, and can immediately sign in through the normal flow.
 *
 * This runs as two steps:
 *   1. POST /migration/validate — prove the Datatracker credentials and return
 *      the Person behind them (their addresses and profile). The verified Person
 *      (and the password, needed to carry the credential over) is stashed
 *      server-side in the session for the completion step.
 *   2. POST /migration/migrate — the user picks which of their emails to use for
 *      the new authentik account and optionally sets a new password; we create it.
 *
 * /validate is a password check against Datatracker made with OUR API key, from
 * OUR address, answering clearly either way — left open it is a credential-stuffing
 * proxy that Datatracker's own throttling never sees the real client of. So it is
 * gated by a captcha (lib/captcha.ts) and limited per client IP and per identifier.
 * The identifier limit counts every attempt, right or wrong: counting only failures
 * would need the answer first, which is the thing being rationed.
 *
 * Nothing here is exposed to admins — it is purely a self-service path for
 * public users crossing over from the old system.
 */

/**
 * The two-step handoff this route needs to remember between /validate and
 * /migrate: the Person Datatracker vouched for, plus the password it was proved
 * with (so the browser never has to re-send the credential). It is the only
 * thing in the backend's in-memory session — see backend/index.ts.
 */
declare module 'fastify' {
  interface Session {
    migration?: { person: DatatrackerPerson; password: string } | null
  }
}

/** Step 1's body: the credentials to prove against Datatracker. */
interface ValidateBody {
  identifier?: string
  password?: string
  /** The solved captcha token. */
  captcha?: unknown
}

/** Step 2's body: which of the account's emails to use, and an optional new password. */
interface MigrateBody {
  email?: string
  newPassword?: string
}

// An account's username is its sign-up address lower-cased — the same rule as
// enrollment's ietf-enrollment-set-username-from-email policy.
function usernameForEmail(email: string): string {
  return email.trim().toLowerCase()
}

export default async function migrationRoutes(app: FastifyInstance) {
  const ipLimiter = createRateLimiter([
    { max: 10, windowMs: 15 * MINUTE },
    { max: 30, windowMs: DAY }
  ])
  const identifierLimiter = createRateLimiter([
    { max: 5, windowMs: 15 * MINUTE },
    { max: 15, windowMs: DAY }
  ])

  // Return the first of the given emails that already exists in authentik, if
  // any — used to detect an account that has already been migrated. Matched on
  // the username (the address lower-cased) rather than the email, which keeps
  // whatever casing it was entered with, so the match ignores case.
  async function firstMigratedEmail(emails: string[]): Promise<AuthentikUser | null> {
    for (const email of emails) {
      const user = await findUserByUsername(usernameForEmail(email))
      if (user) {
        return user
      }
    }
    return null
  }

  // Step 1: prove ownership against Datatracker and surface the account's
  // addresses and profile for the user to choose from.
  app.post<{ Body: ValidateBody }>('/validate', async (request, reply) => {
    const { identifier, password } = request.body ?? {}
    if (!identifier || !password) {
      return reply.badRequest('identifier and password are required')
    }

    const ip = clientIp(request)
    const allowed = ipLimiter.take(ip)
    if (!allowed.ok) {
      return replyRateLimited(reply, allowed, 'Too many attempts.')
    }
    if (!(await verifyCaptcha(request.body?.captcha, ip))) {
      return replyError(reply, 400, CAPTCHA_FAILED_MESSAGE)
    }
    // After the captcha, so a script can't lock a person out of their own
    // identifier without solving one per attempt.
    const attempts = identifierLimiter.take(String(identifier).trim().toLowerCase())
    if (!attempts.ok) {
      request.log.warn('migration: identifier attempt limit exceeded')
      return replyRateLimited(reply, attempts, 'Too many attempts for this account.')
    }

    try {
      const person = await verifyDatatrackerCredentials(identifier, password)
      if (!person) {
        return reply.unauthorized('Those Datatracker credentials were not recognised')
      }
      // Datatracker already knows this Person has an account over here, so the
      // migration is done — whatever else we'd find, this is the honest answer.
      if (person.already_linked) {
        return reply.conflict('This account has already been migrated — please sign in')
      }

      const addresses = person.emails.map((email) => email.address)
      if (!addresses.length) {
        return reply.badRequest('No email addresses are associated with this account')
      }

      // Don't double-migrate — send already-migrated users to sign in.
      const existing = await firstMigratedEmail(addresses)
      if (existing) {
        return reply.conflict('This account has already been migrated — please sign in')
      }

      // Stash the verified Person + password for the completion step so the
      // browser never has to re-send the credential.
      request.session.migration = { person, password }

      // Person-scoped, minus `legacy_sub`: the browser has no use for the old
      // subject, and step 2 reads it from the session.
      return {
        person_uuid: person.person_uuid,
        name: person.name,
        emails: person.emails,
        pronouns: person.pronouns,
        github_username: person.github_username,
        portrait_url: person.portrait_url,
        last_login: person.last_login
      }
    } catch (err) {
      if (err instanceof DatatrackerMigrationError) {
        // A key mismatch or a rejected API key is our problem, not the user's —
        // log it loudly, because on screen it is indistinguishable from an outage.
        request.log.error({ err, code: err.code }, 'Datatracker migration verify failed')
        return reply
          .code(err.status)
          .send({ error: 'We could not reach Datatracker to check those credentials. Please try again later.' })
      }
      if (err instanceof AuthentikError) {
        return reply.code(err.status ?? 502).send({ error: err.message })
      }
      throw err
    }
  })

  // Step 2: create the authentik account using the chosen email.
  //
  // TODO: still the placeholder completion path — it mints the account from the
  // verified Person, but does not yet claim the address with Datatracker or
  // write the link back (its claim-email/ and link/ endpoints). Only /validate
  // above talks to the real migration API so far.
  app.post<{ Body: MigrateBody }>('/migrate', async (request, reply) => {
    const { email, newPassword } = request.body ?? {}
    const pending = request.session.migration
    if (!pending) {
      return reply.badRequest('Please validate your credentials first')
    }

    const { person, password } = pending
    const owned = person.emails.some((address) => address.address === email)
    if (!email || !owned) {
      return reply.badRequest('Please choose one of your account emails')
    }

    const username = usernameForEmail(email)

    try {
      // Guard against a race where the account got migrated in the meantime.
      const existing = await findUserByUsername(username)
      if (existing) {
        request.session.migration = null
        return reply.conflict('This account has already been migrated — please sign in')
      }

      // Recreate the account in authentik and set the password. The migration
      // API is Person-scoped and never reveals the Datatracker username, so the
      // chosen address is the new account's username too (lower-cased; the email
      // keeps Datatracker's casing) — the same rule enrollment follows
      // (ietf-enrollment-set-username-from-email).
      const created = await createUser({
        username,
        email,
        name: person.name.full,
        attributes: {
          datatracker: {
            person_uuid: person.person_uuid,
            legacy_sub: person.legacy_sub
          }
        }
      })
      await setUserPassword(created.pk, newPassword || password)

      request.session.migration = null

      return {
        migrated: true,
        username: created.username,
        email: created.email
      }
    } catch (err) {
      if (err instanceof AuthentikError) {
        return reply.code(err.status ?? 502).send({ error: err.message })
      }
      throw err
    }
  })
}
