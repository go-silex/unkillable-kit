import type { ResolvedVisualIdentity, VisualIdentityColorRole } from '@kit/ui/visual-identity'

const messages = {
  fr: {
    title: 'Maintenance en cours',
    eyebrow: 'Accès temporairement suspendu',
    reason: 'Le service est temporairement indisponible pour maintenance.',
    estimated: 'Retour estimé',
    extended: 'Maintenance prolongée',
    in: 'Dans',
    day: 'j',
    retry: 'Réessayer',
    note: 'Merci de votre patience.',
  },
  en: {
    title: 'Maintenance in progress',
    eyebrow: 'Access temporarily suspended',
    reason: 'The service is temporarily unavailable for maintenance.',
    estimated: 'Estimated return',
    extended: 'Extended maintenance',
    in: 'In',
    day: 'd',
    retry: 'Try again',
    note: 'Thank you for your patience.',
  },
}

type MaintenancePageOptions = {
  name: string | undefined
  reason: string | undefined
  locale: keyof typeof messages
  colorScheme: 'light' | 'dark' | 'system'
  returnAt: string | null
  nonce: string
}

export type MaintenancePage = (options: MaintenancePageOptions) => string

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => {
    switch (character) {
      case '&':
        return '&amp;'
      case '<':
        return '&lt;'
      case '>':
        return '&gt;'
      case '"':
        return '&quot;'
      default:
        return '&#39;'
    }
  })
}

export function createMaintenancePage(
  identity: ResolvedVisualIdentity,
  localMarks?: Readonly<Record<string, string>>,
): MaintenancePage {
  let artwork: string | undefined
  for (const path of [identity.assets.icon, identity.assets.logo]) {
    if (path && localMarks && Object.hasOwn(localMarks, path)) {
      artwork = localMarks[path]
      if (artwork) break
    }
  }
  const roles = [
    'background',
    'foreground',
    'card',
    'card-foreground',
    'border',
    'primary',
    'primary-foreground',
    'accent',
    'accent-foreground',
  ] satisfies VisualIdentityColorRole[]
  const modeCss = (mode: 'light' | 'dark') => {
    const { colors } = identity.modes[mode]
    const declarations = roles.map((role) => `--${role}: ${colors[role]};`).join(' ')
    return `:root { color-scheme: ${mode}; ${declarations} }`
  }
  const light = modeCss('light')
  const dark = modeCss('dark')
  const styles = {
    light,
    dark,
    system: `${light}\n    @media (prefers-color-scheme: dark) { ${dark} }`,
  }
  const radius = identity.tokens.radii.base
  const artworkSource = artwork ? `data:image/svg+xml,${encodeURIComponent(artwork)}` : undefined
  return (options) =>
    renderPage(
      options,
      options.name ?? identity.displayName,
      artworkSource,
      styles[options.colorScheme],
      radius,
    )
}

function renderPage(
  { reason, locale, colorScheme, returnAt, nonce }: MaintenancePageOptions,
  name: string,
  artworkSource: string | undefined,
  css: string,
  radius: number,
): string {
  const copy = messages[locale]
  const [initial] = name
  const safeName = escapeHtml(name)
  const safeNonce = escapeHtml(nonce)
  const overdue = returnAt !== null && Date.parse(returnAt) <= Date.now()
  const estimate =
    returnAt === null
      ? ''
      : overdue
        ? `<div class="estimate"><strong>${copy.extended}</strong></div>`
        : `
      <div class="estimate">
        <span class="estimate-label" id="estimate-label" data-extended="${copy.extended}">${copy.estimated}</span>
        <time id="return-time" datetime="${escapeHtml(returnAt)}">${escapeHtml(returnAt)} (UTC)</time>
        <span id="countdown" class="countdown" data-in="${copy.in}" data-day="${copy.day}" aria-hidden="true"></span>
      </div>`
  const script =
    returnAt === null || overdue
      ? ''
      : `
  <script nonce="${safeNonce}">
    (() => {
      const time = document.getElementById('return-time')
      const label = document.getElementById('estimate-label')
      const countdown = document.getElementById('countdown')
      const target = new Date(time.dateTime)
      const format = new Intl.DateTimeFormat(document.documentElement.lang, {
        dateStyle: 'long', timeStyle: 'short'
      })
      time.textContent = format.format(target) + ' (' + format.resolvedOptions().timeZone + ')'
      let timer
      function update() {
        const seconds = Math.ceil((target.getTime() - Date.now()) / 1000)
        if (seconds <= 0) {
          clearInterval(timer)
          label.textContent = label.dataset.extended
          time.hidden = true
          countdown.textContent = ''
          return
        }
        const days = Math.floor(seconds / 86400)
        const hours = Math.floor((seconds % 86400) / 3600)
        const minutes = Math.floor((seconds % 3600) / 60)
        const remaining = seconds % 60
        countdown.textContent = countdown.dataset.in + ' ' +
          (days ? days + ' ' + countdown.dataset.day + ' ' : '') +
          (hours || days ? hours + ' h ' : '') + minutes + ' min ' + remaining + ' s'
      }
      timer = setInterval(update, 1000)
      update()
    })()
  </script>`

  return `<!doctype html>
<html lang="${locale}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="${colorScheme === 'system' ? 'light dark' : colorScheme}">
  <title>Maintenance — ${safeName}</title>
  <style nonce="${safeNonce}">
    ${css}
    :root { --radius: ${radius}rem; }
    * { box-sizing: border-box; }
    body { margin: 0; min-height: 100vh; min-height: 100dvh; background: var(--background); color: var(--foreground); font-family: system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; line-height: 1.5; }
    .shell { width: min(100% - 3rem, 68rem); min-height: 100vh; min-height: 100dvh; margin: auto; display: flex; flex-direction: column; }
    header { padding: 2rem 0; display: flex; align-items: center; gap: .75rem; font-size: .95rem; font-weight: 700; letter-spacing: -.02em; overflow-wrap: anywhere; }
    .mark { flex: none; width: 2rem; height: 2rem; border-radius: var(--radius); background: var(--primary); display: grid; place-items: center; color: var(--primary-foreground); text-transform: uppercase; }
    main { flex: 1; display: grid; grid-template-columns: minmax(0, 1fr); place-items: center; padding: 2rem 0 5rem; }
    .card { width: min(100%, 38rem); padding: clamp(1.75rem, 5vw, 3.5rem); background: var(--card); color: var(--card-foreground); border: 1px solid var(--border); border-radius: calc(var(--radius) * 2); }
    .symbol { width: 3.5rem; height: 3.5rem; display: grid; place-items: center; background: var(--accent); color: var(--accent-foreground); border-radius: var(--radius); margin-bottom: 2rem; }
    .artwork { display: block; width: auto; height: 3.5rem; max-width: 100%; object-fit: contain; object-position: left center; margin-bottom: 2rem; }
    .eyebrow { font-size: .75rem; font-weight: 750; letter-spacing: .12em; text-transform: uppercase; margin: 0 0 .75rem; }
    h1 { font-size: clamp(2rem, 5vw, 3rem); line-height: 1.1; letter-spacing: -.045em; margin: 0 0 1.25rem; }
    .reason { font-size: 1.05rem; line-height: 1.7; margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
    .estimate { margin-top: 2rem; padding: 1rem 0; border-top: 1px solid var(--border); border-bottom: 1px solid var(--border); display: flex; flex-wrap: wrap; align-items: baseline; gap: .3rem .75rem; font-size: .9rem; }
    .estimate-label { width: 100%; font-size: .75rem; font-weight: 700; text-transform: uppercase; letter-spacing: .06em; }
    time { font-weight: 650; }
    .countdown { font-variant-numeric: tabular-nums; }
    .button { display: inline-flex; align-items: center; justify-content: center; margin-top: 2rem; padding: .8rem 1.15rem; min-height: 3rem; border-radius: var(--radius); background: var(--primary); color: var(--primary-foreground); font-size: .95rem; font-weight: 700; text-decoration: none; }
    .button:hover { text-decoration: underline; }
    .button:focus-visible { outline: 3px solid var(--card-foreground); outline-offset: 4px; }
    .note { font-size: .85rem; margin: 1.25rem 0 0; }
    @media (max-width: 480px) { .shell { width: min(100% - 2rem, 68rem); } header { padding: 1.25rem 0; } main { padding: 1rem 0 3rem; } .button { width: 100%; } }
  </style>
</head>
<body>
  <div class="shell">
    <header><span class="mark" aria-hidden="true">${escapeHtml(initial ?? '')}</span><span>${safeName}</span></header>
    <main>
      <section class="card" aria-labelledby="title">
        ${
          artworkSource
            ? `<img class="artwork" src="${artworkSource}" alt="">`
            : '<div class="symbol" aria-hidden="true"><svg width="30" height="30" viewBox="0 0 30 30" fill="none"><circle cx="15" cy="15" r="10" stroke="currentColor" stroke-width="1.5"/><path d="M15 9v6l4 2" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg></div>'
        }
        <p class="eyebrow">${copy.eyebrow}</p>
        <h1 id="title">${copy.title}</h1>
        <p class="reason">${escapeHtml(reason || copy.reason)}</p>${estimate}
        <a class="button" href="/">${copy.retry}</a>
        <p class="note">${copy.note}</p>
      </section>
    </main>
  </div>${script}
</body>
</html>`
}
