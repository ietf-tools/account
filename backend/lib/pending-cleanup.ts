import type { FastifyBaseLogger } from 'fastify'

import { config } from './config.ts'
import { errorMessage } from './errors.ts'
import { deleteUser, getUser, listUnconfirmedCandidates } from './authentik.ts'
import type { AuthentikUser } from './authentik.ts'
import { HOUR, MINUTE } from './rate-limit.ts'

/**
 * Deleting sign-ups that were never confirmed.
 *
 * Manual enrollment creates the account *before* the address is proved, inactive,
 * and nothing in authentik ever removes it. Left alone those rows pile up, each
 * one a standing target the password-reset flow will keep mailing (a reset doubles
 * as "resend my confirmation link"), carrying a display name a stranger chose —
 * and each one holds its address as a username, so anyone can stop someone else
 * registering with theirs. This sweep deletes them once the sign-up is
 * PENDING_ACCOUNT_EXPIRY_HOURS old.
 *
 * ── What may be deleted ───────────────────────────────────────────────────────
 * Deletion is irreversible, so the rule is narrow and every part of it is read
 * from authentik at the moment of deletion, never remembered:
 *
 *   inactive  AND  never signed in  AND  an ordinary (internal, non-superuser)
 *   account  AND  `attributes.pending_verification === true`  AND  joined before
 *   the cutoff
 *
 * That is exactly "awaiting confirmation" as authentik/ietf-flows/ietf-account-status.yaml
 * defines it. Confirming activates the account and drops the marker; deactivating
 * (a ban) drops the marker too — so neither a real account nor a banned one can
 * match, and a banned address stays taken. Accounts from before the marker existed
 * have none and are left alone.
 *
 * The list call's filters only narrow the candidates. authentik silently ignores a
 * filter it doesn't know, which would hand back every user, so each candidate is
 * fetched again on its own and judged by `isExpiredPendingSignup` — which also
 * closes the gap where someone confirms between the list and the delete.
 */

const SWEEP_INTERVAL_MS = HOUR
// The first sweep waits a little so a crash-looping pod isn't sweeping on each start.
const FIRST_SWEEP_DELAY_MS = 2 * MINUTE
// A ceiling per sweep. Far above ordinary volume; if something upstream ever went
// wrong in a way the checks above didn't catch, this is what bounds the damage to
// a number someone can still reason about. The rest wait for the next sweep.
const MAX_DELETIONS_PER_SWEEP = 200

/** Is this account an unconfirmed sign-up that joined before `cutoffMs`? */
export function isExpiredPendingSignup(user: AuthentikUser, cutoffMs: number): boolean {
  if (user.is_active !== false || user.is_superuser === true || user.type !== 'internal') {
    return false
  }
  // Must be reported, and as null: a response that merely omits the field proves nothing.
  if (user.last_login !== null) {
    return false
  }
  if (user.attributes?.pending_verification !== true) {
    return false
  }
  const joined = Date.parse(String(user.date_joined ?? ''))
  return !Number.isNaN(joined) && joined < cutoffMs
}

async function sweep(log: FastifyBaseLogger): Promise<void> {
  const cutoffMs = Date.now() - config.pendingAccountExpiryHours * HOUR
  const candidates = (await listUnconfirmedCandidates(new Date(cutoffMs))).filter((user) => {
    return isExpiredPendingSignup(user, cutoffMs)
  })

  let deleted = 0
  for (const candidate of candidates) {
    if (deleted >= MAX_DELETIONS_PER_SWEEP) {
      log.warn(
        { remaining: candidates.length - deleted },
        'pending-cleanup: per-sweep limit reached, the rest wait for the next sweep'
      )
      break
    }
    try {
      // Judge the account as it is now, not as the list reported it.
      const fresh = await getUser(candidate.pk)
      if (String(fresh.pk) !== String(candidate.pk) || !isExpiredPendingSignup(fresh, cutoffMs)) {
        continue
      }
      await deleteUser(fresh.pk)
      deleted += 1
      log.info(
        { pk: fresh.pk, username: fresh.username, joined: fresh.date_joined },
        'pending-cleanup: deleted unconfirmed sign-up'
      )
    } catch (err) {
      // One account failing (already gone, a transient error) must not stop the rest.
      log.warn(
        { pk: candidate.pk, err: errorMessage(err) },
        'pending-cleanup: could not delete account'
      )
    }
  }
  if (deleted > 0) {
    log.info({ deleted }, 'pending-cleanup: sweep finished')
  }
}

/**
 * Start the hourly sweep, if it is enabled (see `pendingAccountExpiryHours` in
 * lib/config.ts) and there is an admin token to run it with. Safe with more than
 * one replica: every delete is preceded by its own check, so two sweeps racing
 * just find the account already gone.
 */
export function startPendingAccountCleanup(log: FastifyBaseLogger): void {
  if (config.pendingAccountExpiryHours <= 0) {
    log.info('pending-cleanup: disabled (PENDING_ACCOUNT_EXPIRY_HOURS is 0)')
    return
  }
  if (!config.authentik.apiToken) {
    log.warn('pending-cleanup: AUTHENTIK_API_TOKEN is not set, unconfirmed sign-ups will not expire')
    return
  }

  let running = false
  const run = () => {
    // A sweep slower than the interval must not overlap the next one.
    if (running) {
      return
    }
    running = true
    sweep(log)
      .catch((err: unknown) => {
        log.error({ err: errorMessage(err) }, 'pending-cleanup: sweep failed')
      })
      .finally(() => {
        running = false
      })
  }

  // unref'd: these timers must never be what keeps the process alive.
  setTimeout(run, FIRST_SWEEP_DELAY_MS).unref()
  setInterval(run, SWEEP_INTERVAL_MS).unref()
  log.info(
    { expiryHours: config.pendingAccountExpiryHours },
    'pending-cleanup: unconfirmed sign-ups will be deleted after this many hours'
  )
}
