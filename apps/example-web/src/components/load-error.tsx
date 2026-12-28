import { Button } from '@kit/ui'
import { apiErrorToMessage } from '../lib/api'
import type { Messages } from '../messages/fr'

/** Failed-query chrome. `alert` and `compact` stay per call site. */
export function LoadError({
  m,
  error,
  onRetry,
  compact = false,
  alert = false,
}: {
  m: Messages
  error: unknown
  onRetry?: () => void
  compact?: boolean
  alert?: boolean
}) {
  return (
    <div
      role={alert ? 'alert' : undefined}
      className={`flex flex-col items-center justify-center gap-3 rounded-lg border border-dashed border-destructive/40 text-center ${
        compact ? 'py-8' : 'py-12'
      }`}
    >
      <p className="text-sm font-medium text-destructive">{m.loadFailed}</p>
      <p className="max-w-sm text-xs text-muted-foreground">{apiErrorToMessage(error, m)}</p>
      {onRetry ? (
        <Button type="button" variant="secondary" size="sm" onClick={() => void onRetry()}>
          {m.retry}
        </Button>
      ) : null}
    </div>
  )
}
