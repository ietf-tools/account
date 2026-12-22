import type { FastifyInstance } from 'fastify'

import { captchaWidget } from '../lib/captcha.ts'

/**
 * What the SPA needs to render the captcha on the backend-driven, unauthenticated
 * forms (recover-account.vue, migrate.vue): the provider script and the public
 * site key, or `siteKey: null` when the backend isn't enforcing one. Served from
 * here rather than baked into the SPA build so the widget and the check that
 * requires it can't be configured apart — see lib/captcha.ts.
 */
export default async function captchaRoutes(app: FastifyInstance) {
  app.get('/captcha', async () => captchaWidget())
}
