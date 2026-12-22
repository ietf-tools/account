import 'dotenv/config'

function required(name: string): string {
  const value = process.env[name]
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`)
  }
  return value
}

// A numeric setting that must be zero or more; anything else throws at boot rather
// than silently disabling the limit it configures.
function nonNegativeNumber(name: string, fallback: number): number {
  const raw = process.env[name]
  if (raw === undefined || raw.trim() === '') {
    return fallback
  }
  const value = Number(raw)
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`Invalid ${name} "${raw}" (expected a number, 0 or more)`)
  }
  return value
}

// Normalise a URL path prefix to a single leading slash and no trailing slash
// ("/app/api/" -> "/app/api", "api" -> "/api"). An empty/"/" value yields "",
// i.e. routes mount at the root.
function normalisePrefix(value: string): string {
  const trimmed = value.trim().replace(/^\/+|\/+$/g, '')
  return trimmed ? `/${trimmed}` : ''
}

// Split a comma/whitespace separated domain list into bare lower-cased hostnames,
// tolerating the "@ietf.org" and "ietf.org." spellings people naturally write.
// Kept byte-for-byte in step with the same parse in nuxt.config.ts, which reads
// the same env var (see blockedEmailDomains below).
function parseDomainList(value: string): string[] {
  return value
    .split(/[,\s]+/)
    .map((entry) => entry.trim().toLowerCase().replace(/^@+/, '').replace(/\.+$/, ''))
    .filter(Boolean)
}

// Parse SERVICE_API_CLIENTS / SERVICE_API_USER_CLIENTS: comma/whitespace separated
// `<application-slug>=<client-id>` pairs, one per authentik OAuth2 provider whose
// tokens are accepted (see lib/service-auth.ts). A malformed entry throws at boot
// rather than silently locking that app out.
function parseServiceClients(name: string): { slug: string; clientId: string }[] {
  return (process.env[name] ?? '')
    .split(/[,\s]+/)
    .filter(Boolean)
    .map((entry) => {
      const match = /^([a-z0-9_-]+)=(\S+)$/i.exec(entry)
      if (!match) {
        throw new Error(
          `Invalid ${name} entry "${entry}" (expected <application-slug>=<client-id>)`
        )
      }
      return { slug: match[1], clientId: match[2] }
    })
}

// A comma separated list of authentik group names, kept as written: names are
// case-sensitive and may contain spaces ("authentik Admins"), so only commas split.
function parseNameList(value: string): string[] {
  return value
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
}

export const config = {
  port: Number(process.env.BACKEND_PORT ?? 4000),
  isProd: process.env.NODE_ENV === 'production',
  frontendUrl: process.env.FRONTEND_URL ?? 'http://localhost:3000',

  // The request header the edge sets to the real client IP, lower-cased — see
  // lib/client-ip.ts for why `request.ip` can't be used behind Cloudflare. Defaults
  // to Cloudflare's in production; set it empty to fall back to `request.ip`.
  clientIpHeader: (
    process.env.CLIENT_IP_HEADER ??
    (process.env.NODE_ENV === 'production' ? 'cf-connecting-ip' : '')
  )
    .trim()
    .toLowerCase(),

  // Cloudflare Turnstile for the backend's unauthenticated routes (account
  // recovery, the Datatracker migration check) — see lib/captcha.ts. Both keys or
  // neither: with either unset the check is skipped.
  turnstile: {
    siteKey: process.env.TURNSTILE_SITE_KEY ?? '',
    secretKey: process.env.TURNSTILE_SECRET_KEY ?? ''
  },

  // How long a manual sign-up may sit unconfirmed before the backend deletes it
  // (lib/pending-cleanup.ts). Off unless asked for outside production: a dev
  // backend usually points at a shared authentik, and deleting accounts there
  // should never be a side effect of `npm run dev`. 0 disables it.
  pendingAccountExpiryHours: nonNegativeNumber(
    'PENDING_ACCOUNT_EXPIRY_HOURS',
    process.env.NODE_ENV === 'production' ? 48 : 0
  ),

  // Bounds on backend-sent mail beyond the per-account / per-recipient limits in
  // lib/mail-limits.ts.
  mail: {
    // Ceiling on ALL mail this process sends in an hour (lib/mailer.ts). A backstop
    // for whatever the finer limits miss; hitting it is logged as an error.
    hourlyLimit: nonNegativeNumber('MAIL_HOURLY_LIMIT', 300),
    // How old an account must be before it can request an email change or add a
    // recovery address. 0 disables the hold.
    newAccountHoldHours: nonNegativeNumber('NEW_ACCOUNT_MAIL_HOLD_HOURS', 24)
  },

  // Path the API is served under. authentik owns the domain root (incl. its own
  // /api) on account.ietf.org and the app is mounted at /app, so in production
  // the backend serves at /app/api and the edge forwards without stripping the
  // prefix. Default "/api" keeps local dev (and the Nuxt dev proxy) unchanged.
  apiPrefix: normalisePrefix(process.env.API_PREFIX ?? '/api'),

  // Email domains that may not be attached to an account: sign-up, social sign-up,
  // recovery addresses and the verified email change all refuse them (see
  // lib/email-domains.ts for the matching rule). @ietf.org is blocked because those
  // addresses are institutional aliases, not mailboxes a person keeps — an account
  // reachable only through one is unrecoverable the moment its owner moves on.
  //
  // nuxt.config.ts reads this SAME env var, so one setting drives the backend gate
  // and the SPA's inline check. Registration is neither one's gate — the browser
  // drives the enrollment flow straight against authentik, so that gate is a policy
  // over there, holding its own copy of the list (the ietf-enrollment-allow-email-domain
  // policy in authentik/ietf-flows/ietf-enrollment.yaml — keep the three in sync).
  blockedEmailDomains: parseDomainList(process.env.BLOCKED_EMAIL_DOMAINS ?? 'ietf.org,rfc-editor.org'),

  session: {
    secret: required('SESSION_SECRET'),
    secure: process.env.SESSION_SECURE === 'true',
    // 7 days
    maxAge: 1000 * 60 * 60 * 24 * 7
  },

  authentik: {
    // Normalise: strip any trailing slash so we can join paths safely.
    url: required('AUTHENTIK_URL').replace(/\/+$/, ''),
    // Service-account token — used by backend features (legacy migration,
    // verified email change). Flow slugs live in the frontend (the SPA drives
    // flows directly).
    apiToken: process.env.AUTHENTIK_API_TOKEN ?? ''
  },

  // GitHub REST API, used only to resolve a linked GitHub account's numeric id to
  // its username (Connected Services → refresh; see routes/github.ts). Optional:
  // without a token the lookup still works but is rate limited to 60/hour for the
  // whole server. Any classic PAT with no scopes lifts that to 5000/hour.
  github: {
    apiToken: process.env.GITHUB_API_TOKEN ?? ''
  },

  // Absolute base URL of the SPA, used to build links in emails the backend
  // sends (currently the email-change confirmation). In production the app is
  // mounted under /app on account.ietf.org, so this includes the /app prefix.
  // Defaults to the dev frontend + /app.
  publicAppUrl: (
    process.env.PUBLIC_APP_URL ?? `${process.env.FRONTEND_URL ?? 'http://localhost:3000'}/app`
  ).replace(/\/+$/, ''),

  // SMTP, for backend-sent transactional email (the email-change verification).
  // Optional: the email-change feature throws a clear error if unconfigured.
  // Point it at the same SMTP server authentik uses.
  smtp: {
    host: process.env.SMTP_HOST ?? '',
    port: Number(process.env.SMTP_PORT ?? 587),
    // true for implicit TLS (port 465); false uses STARTTLS (port 587).
    secure: process.env.SMTP_SECURE === 'true',
    user: process.env.SMTP_USER ?? '',
    pass: process.env.SMTP_PASSWORD ?? '',
    from: process.env.SMTP_FROM ?? 'IETF Account <noreply@ietf.org>'
  },

  // Datatracker's account-migration API — how /migrate proves a person's existing
  // Datatracker password before we build them an account here (see
  // lib/datatracker-migration.ts). The public key is the one the password is
  // sealed to; it is Datatracker's, so only Datatracker can open the envelope.
  // A PEM carried in an env var is usually written with escaped newlines, so
  // accept that spelling as well as a genuinely multi-line value.
  datatrackerMigration: {
    endpoint: process.env.DATATRACKER_MIGRATION_API_ENDPOINT ?? '',
    apiToken: process.env.DATATRACKER_MIGRATION_API_TOKEN ?? '',
    publicKey: (process.env.DATATRACKER_MIGRATION_PUBLIC_KEY ?? '').replace(/\\n/g, '\n').trim()
  },

  // S3-compatible object storage for uploaded avatars. Optional: only the avatar
  // upload feature needs it (it throws a clear error if a user uploads while
  // unconfigured). Storing the image as an object and putting its URL — not the
  // bytes — in authentik keeps the OIDC `picture` claim small and cacheable for
  // other apps. `endpoint` is for S3-compatibles like MinIO (leave blank for AWS
  // S3). `publicUrl` is the base other apps fetch the image from (the bucket's
  // public URL or a CDN in front of it); we append the object key to it.
  storage: {
    endpoint: process.env.AVATAR_S3_ENDPOINT ?? '',
    region: process.env.AVATAR_S3_REGION ?? 'us-east-1',
    bucket: process.env.AVATAR_S3_BUCKET ?? '',
    accessKeyId: process.env.AVATAR_S3_ACCESS_KEY_ID ?? '',
    secretAccessKey: process.env.AVATAR_S3_SECRET_ACCESS_KEY ?? '',
    publicUrl: (process.env.AVATAR_S3_PUBLIC_URL ?? '').replace(/\/+$/, ''),
    // Object key prefix. Defaults to none, so files sit at the bucket root
    // (the bucket is already served from a dedicated host, e.g. avatars.…).
    keyPrefix: (process.env.AVATAR_S3_KEY_PREFIX ?? '').replace(/^\/+/, ''),
    // MinIO and most non-AWS S3s need path-style addressing (bucket in the path,
    // not the host). Defaults on when a custom endpoint is set.
    forcePathStyle: process.env.AVATAR_S3_FORCE_PATH_STYLE
      ? process.env.AVATAR_S3_FORCE_PATH_STYLE === 'true'
      : Boolean(process.env.AVATAR_S3_ENDPOINT)
  },

  // Service API for our other apps on the same authentik (currently just
  // deactivating abusive accounts — see routes/service.ts). Callers send an
  // authentik-issued bearer token, verified in lib/service-auth.ts, of one of two
  // kinds — each list empty = that kind is refused:
  //   * clients: the app itself, via the client_credentials grant on a provider
  //     dedicated to this API (for automation);
  //   * userClients: a person signed in to the app, forwarding their own access
  //     token from the app's sign-in provider; admitted only if its `groups` claim
  //     names one of userGroups.
  service: {
    clients: parseServiceClients('SERVICE_API_CLIENTS'),
    userClients: parseServiceClients('SERVICE_API_USER_CLIENTS'),
    // Unlike protectedGroups, an empty value means *nobody*: this list grants.
    userGroups: parseNameList(process.env.SERVICE_API_USER_GROUPS ?? 'team-staff,team-dev'),
    // Accounts in any of these groups (directly or through a parent group) can't
    // be deactivated through the service API. An empty value falls back to the
    // default rather than protecting nobody.
    protectedGroups: parseNameList(process.env.SERVICE_PROTECTED_GROUPS || 'team-staff,team-dev')
  }
}
