import { config } from './config.ts'
import { errorMessage } from './errors.ts'

/**
 * Captcha (Cloudflare Turnstile) for the backend's *unauthenticated* routes —
 * account recovery and the Datatracker migration check. authentik's own flows
 * carry a captcha stage; these two never pass through a flow, so without this
 * nothing distinguishes a person from a script.
 *
 * Optional: with TURNSTILE_SITE_KEY / TURNSTILE_SECRET_KEY unset the check is
 * skipped (local dev), and index.ts warns at boot in production. The SPA learns
 * whether to render a widget from GET /captcha (routes/captcha.ts), so the keys
 * live in one place.
 */

const VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify'
const SCRIPT_URL = 'https://challenges.cloudflare.com/turnstile/v0/api.js'
const VERIFY_TIMEOUT_MS = 10 * 1000

export function captchaEnabled(): boolean {
  return Boolean(config.turnstile.siteKey && config.turnstile.secretKey)
}

/** What the SPA needs to render the widget, or `siteKey: null` when disabled. */
export function captchaWidget(): { siteKey: string | null; jsUrl: string } {
  return { siteKey: captchaEnabled() ? config.turnstile.siteKey : null, jsUrl: SCRIPT_URL }
}

/**
 * Is this a token the provider vouches for? True when the captcha is disabled.
 * Fails closed: a missing token, a rejected one and an unreachable provider are
 * all `false` — a token is single-use, so the caller must solve a new one anyway.
 */
export async function verifyCaptcha(token: unknown, ip?: string): Promise<boolean> {
  if (!captchaEnabled()) {
    return true
  }
  if (typeof token !== 'string' || !token || token.length > 4096) {
    return false
  }
  const form = new URLSearchParams({ secret: config.turnstile.secretKey, response: token })
  if (ip) {
    form.set('remoteip', ip)
  }
  try {
    const response = await fetch(VERIFY_URL, {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS)
    })
    const body = (await response.json()) as { success?: boolean }
    return body.success === true
  } catch (err) {
    console.warn(`captcha: verification request failed: ${errorMessage(err)}`)
    return false
  }
}

export const CAPTCHA_FAILED_MESSAGE =
  'The security check did not complete. Please try it again.'
