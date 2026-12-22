import { config } from './config.ts'
import { isPlainObject } from './attributes.ts'
import { createRateLimiter, DAY, HOUR, MINUTE } from './rate-limit.ts'
import type { LimitResult } from './rate-limit.ts'
import type { AuthentikUser } from './authentik.ts'

/**
 * Who may make the backend send mail, and how often.
 *
 * Every mail this backend sends goes to an address its recipient did not
 * necessarily ask to hear from: the email-change and add-recovery-address
 * confirmations go wherever a signed-in user types. Unthrottled, one account is a
 * mail cannon pointed at anyone — which is how these routes were abused. Three
 * independent bounds, each closing what the others leave open:
 *
 *   * per account   — how much mail one account can cause, whatever the recipients;
 *   * per recipient — how much one mailbox can be sent, whoever is asking;
 *   * new accounts  — none at all for the first hours, so a throwaway account
 *                     can't be registered and used in the same breath.
 *
 * The process-wide ceiling on top of these lives in lib/mailer.ts, where every
 * send passes. All of it is in-memory — see the caveat in lib/rate-limit.ts.
 */

// Shared by the email-change and add-recovery-address requests: they are the same
// capability (mail to an address of the caller's choosing).
const accountLimiter = createRateLimiter([
  { max: 5, windowMs: HOUR },
  { max: 10, windowMs: DAY }
])

const recipientLimiter = createRateLimiter([
  { max: 1, windowMs: 5 * MINUTE },
  { max: 5, windowMs: DAY }
])

// One mailbox, however it is spelled: case-folded, and without a `+tag`, which
// most providers deliver to the same inbox as the bare address.
function mailboxKey(email: string): string {
  const address = email.trim().toLowerCase()
  const at = address.lastIndexOf('@')
  if (at < 0) {
    return address
  }
  return `${address.slice(0, at).split('+')[0]}${address.slice(at)}`
}

/** Count one confirmation mail against the account asking for it. */
export function takeAccountMailQuota(pk: string | number): LimitResult {
  return accountLimiter.take(String(pk))
}

/**
 * Count one mail against the mailbox it would go to. Kept per `purpose` so a flow
 * can't be starved through another one: without that, burning a mailbox's quota
 * with email-change requests would also stop its owner's account-recovery link.
 */
export function takeRecipientMailQuota(purpose: string, email: string): LimitResult {
  return recipientLimiter.take(`${purpose}:${mailboxKey(email)}`)
}

// Accounts created by the Datatracker migration are vouched for by an existing
// Datatracker login (routes/migration.ts), and adding recovery addresses straight
// after migrating is exactly what they should do — so they are not held.
function vouchedByDatatracker(user: AuthentikUser): boolean {
  const datatracker = user.attributes?.datatracker
  return isPlainObject(datatracker) && Boolean(datatracker.person_uuid)
}

/**
 * If this account is too new to send confirmation mail, the time it becomes able
 * to; otherwise null. `user` must be the admin view (getUser) — it carries
 * `date_joined` and `attributes`. An account with no readable join date is not
 * held: that would lock out everyone if authentik ever stopped reporting it.
 */
export function mailHoldUntil(user: AuthentikUser): Date | null {
  const holdMs = config.mail.newAccountHoldHours * HOUR
  if (holdMs <= 0 || vouchedByDatatracker(user)) {
    return null
  }
  const joined = Date.parse(String(user.date_joined ?? ''))
  if (Number.isNaN(joined)) {
    return null
  }
  const until = joined + holdMs
  return until > Date.now() ? new Date(until) : null
}

/** The refusal a held account sees; `action` completes "…before you can". */
export function mailHoldMessage(until: Date, action: string): string {
  const hours = Math.max(1, Math.ceil((until.getTime() - Date.now()) / HOUR))
  return (
    `To protect against abuse, new accounts have to wait before they can ${action}. ` +
    `Please try again in about ${hours} hour${hours === 1 ? '' : 's'}.`
  )
}
