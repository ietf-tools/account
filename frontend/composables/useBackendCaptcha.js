// The captcha on the backend-driven, unauthenticated forms (recover-account.vue,
// migrate.vue). authentik's flows bring their own captcha stage; these two forms
// post to the app backend instead, which verifies the token itself — see
// backend/lib/captcha.ts.
//
// The backend says whether it wants one (GET /captcha): `challenge` stays null
// when it doesn't, and the form simply submits without a token. When it does,
// `challenge` is shaped like an authentik `ak-stage-captcha` challenge so
// CaptchaStage.vue can render it unchanged.
export function useBackendCaptcha() {
  const api = useApi()

  const challenge = ref(null)
  const token = ref('')

  onMounted(async () => {
    try {
      const widget = await api('/captcha')
      if (widget?.siteKey) {
        challenge.value = { js_url: widget.jsUrl, site_key: widget.siteKey, interactive: true }
      }
    } catch {
      // Treated as "no captcha": if the backend does require one it says so when
      // the form is submitted, which is a clearer failure than a form that won't load.
    }
  })

  function onToken(value) {
    token.value = value
  }

  // A token is single-use, so every submit — accepted or not — needs a new one.
  // CaptchaStage rebuilds its widget when it is handed a new challenge object.
  function reset() {
    token.value = ''
    if (challenge.value) {
      challenge.value = { ...challenge.value }
    }
  }

  // True when a captcha is required and hasn't been solved yet.
  const unsolved = computed(() => Boolean(challenge.value) && !token.value)

  return { challenge, token, unsolved, onToken, reset }
}
