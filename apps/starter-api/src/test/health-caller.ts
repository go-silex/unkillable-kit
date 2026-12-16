// Local caller only. The test binds this Worker to Health, never to the default export.
export default {
  fetch(request: Request, env: { HEALTH: Fetcher }) {
    return env.HEALTH.fetch(request)
  },
}
