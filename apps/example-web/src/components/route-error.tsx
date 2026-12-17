import { buttonVariants } from '@kit/ui'
import type { ErrorComponentProps } from '@tanstack/react-router'
import { Link } from '@tanstack/react-router'
import { useEffect } from 'react'
import { useLocale } from '../lib/locale'
import { reportException } from '../lib/observability'

/** TanStack Router defaultErrorComponent — ShipFast-style error + support CTA. */
export function RouteErrorComponent({ error }: ErrorComponentProps) {
  const { m } = useLocale()
  // The router catches this error, so no window listener sees it: report it explicitly.
  useEffect(() => reportException(error, 'web.route-error'), [error])
  const detail = error instanceof Error ? error.message : error != null ? String(error) : ''
  const support = `mailto:support@example.com?subject=${encodeURIComponent(m.errPageTitle)}`

  return (
    <div className="flex min-h-svh flex-col items-center justify-center gap-4 p-8 text-center">
      <h1 className="text-2xl font-semibold tracking-tight">{m.errPageTitle}</h1>
      <p className="max-w-md text-sm text-muted-foreground">{m.loadFailed}</p>
      {import.meta.env.DEV && detail ? (
        <pre className="max-w-lg overflow-auto rounded-md border bg-muted p-3 text-left text-xs">
          {detail}
        </pre>
      ) : null}
      <div className="flex flex-wrap items-center justify-center gap-2">
        <Link to="/" className={buttonVariants({ variant: 'outline' })}>
          {m.navDashboard}
        </Link>
        <a href={support} className={buttonVariants()}>
          {m.errSupportCta}
        </a>
      </div>
    </div>
  )
}
