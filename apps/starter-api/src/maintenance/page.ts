type MaintenancePageOptions = {
  name: string
  reason: string
  returnAt: string | null
  nonce: string
}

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

export function maintenancePage({ name, reason, returnAt, nonce }: MaintenancePageOptions): string {
  const safeName = escapeHtml(name)
  const safeNonce = escapeHtml(nonce)
  const overdue = returnAt !== null && Date.parse(returnAt) <= Date.now()
  const estimate =
    returnAt === null
      ? ''
      : overdue
        ? '<div class="estimate"><strong>Maintenance prolongée</strong></div>'
        : `
      <div class="estimate">
        <span class="estimate-label" id="estimate-label">Retour estimé</span>
        <time id="return-time" datetime="${escapeHtml(returnAt)}">${escapeHtml(returnAt)} (UTC)</time>
        <span id="countdown" class="countdown" aria-hidden="true"></span>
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
      time.textContent = new Intl.DateTimeFormat('fr-FR', {
        dateStyle: 'long', timeStyle: 'short'
      }).format(target) + ' (' + Intl.DateTimeFormat().resolvedOptions().timeZone + ')'
      let timer
      function update() {
        const seconds = Math.ceil((target.getTime() - Date.now()) / 1000)
        if (seconds <= 0) {
          clearInterval(timer)
          label.textContent = 'Maintenance prolongée'
          time.hidden = true
          countdown.textContent = ''
          return
        }
        const days = Math.floor(seconds / 86400)
        const hours = Math.floor((seconds % 86400) / 3600)
        const minutes = Math.floor((seconds % 3600) / 60)
        const remaining = seconds % 60
        countdown.textContent = 'Dans ' + (days ? days + ' j ' : '') +
          (hours || days ? hours + ' h ' : '') + minutes + ' min ' + remaining + ' s'
      }
      timer = setInterval(update, 1000)
      update()
    })()
  </script>`

  return `<!doctype html>
<html lang="fr">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light dark">
  <title>Maintenance — ${safeName}</title>
  <style nonce="${safeNonce}">
    :root { color-scheme: light dark; --bg: #f5f5f0; --surface: #fff; --ink: #1b2926; --muted: #596964; --line: #dce5df; --accent: #286957; --soft: #e6f2e9; --button: #193e34; --button-text: #fff; }
    * { box-sizing: border-box; }
    body { margin: 0; min-height: 100vh; min-height: 100dvh; background: var(--bg); color: var(--ink); font-family: system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; line-height: 1.5; }
    .shell { width: min(100% - 3rem, 68rem); min-height: 100vh; min-height: 100dvh; margin: auto; display: flex; flex-direction: column; }
    header { padding: 2rem 0; display: flex; align-items: center; gap: .75rem; font-size: .95rem; font-weight: 700; letter-spacing: -.02em; overflow-wrap: anywhere; }
    .mark { flex: none; width: 2rem; height: 2rem; border-radius: .65rem; background: var(--button); display: grid; place-items: center; color: var(--button-text); }
    main { flex: 1; display: grid; grid-template-columns: minmax(0, 1fr); place-items: center; padding: 2rem 0 5rem; }
    .card { width: min(100%, 38rem); padding: clamp(1.75rem, 5vw, 3.5rem); background: var(--surface); border: 1px solid var(--line); border-radius: 1.5rem; box-shadow: 0 18px 60px -35px #203c2e38; }
    .symbol { width: 3.5rem; height: 3.5rem; display: grid; place-items: center; background: var(--soft); color: var(--accent); border-radius: 1rem; margin-bottom: 2rem; }
    .eyebrow { color: var(--accent); font-size: .75rem; font-weight: 750; letter-spacing: .12em; text-transform: uppercase; margin: 0 0 .75rem; }
    h1 { font-size: clamp(2rem, 5vw, 3rem); line-height: 1.1; letter-spacing: -.045em; margin: 0 0 1.25rem; }
    .reason { color: var(--muted); font-size: 1.05rem; line-height: 1.7; margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
    .estimate { margin-top: 2rem; padding: 1rem 0; border-top: 1px solid var(--line); border-bottom: 1px solid var(--line); display: flex; flex-wrap: wrap; align-items: baseline; gap: .3rem .75rem; font-size: .9rem; }
    .estimate-label { width: 100%; color: var(--muted); font-size: .75rem; font-weight: 700; text-transform: uppercase; letter-spacing: .06em; }
    time { font-weight: 650; }
    .countdown { color: var(--accent); font-variant-numeric: tabular-nums; }
    .button { display: inline-flex; align-items: center; justify-content: center; gap: .6rem; margin-top: 2rem; padding: .8rem 1.15rem; min-height: 3rem; border-radius: .75rem; background: var(--button); color: var(--button-text); font-size: .95rem; font-weight: 700; text-decoration: none; }
    .button:hover { opacity: .88; }
    .button:focus-visible { outline: 3px solid var(--accent); outline-offset: 4px; }
    .note { color: var(--muted); font-size: .85rem; margin: 1.25rem 0 0; }
    @media (max-width: 480px) { .shell { width: min(100% - 2rem, 68rem); } header { padding: 1.25rem 0; } main { padding: 1rem 0 3rem; } .button { width: 100%; } }
    @media (prefers-color-scheme: dark) { :root { --bg: #101b18; --surface: #192722; --ink: #edf5ef; --muted: #b0c1b6; --line: #34493e; --accent: #9bd5b3; --soft: #294536; --button: #b7e5c7; --button-text: #10251a; } }
  </style>
</head>
<body>
  <div class="shell">
    <header><span class="mark" aria-hidden="true"><svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M10 1v18M1 10h18M4 4l12 12M4 16 16 4"/></svg></span><span>${safeName}</span></header>
    <main>
      <section class="card" aria-labelledby="title">
        <div class="symbol" aria-hidden="true"><svg width="30" height="30" viewBox="0 0 30 30" fill="none"><circle cx="15" cy="15" r="10" stroke="currentColor" stroke-width="1.5"/><path d="M15 9v6l4 2" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg></div>
        <p class="eyebrow">Accès temporairement suspendu</p>
        <h1 id="title">Maintenance en cours</h1>
        <p class="reason">${escapeHtml(reason)}</p>${estimate}
        <a class="button" href="/">Réessayer</a>
        <p class="note">Merci de votre patience.</p>
      </section>
    </main>
  </div>${script}
</body>
</html>`
}
