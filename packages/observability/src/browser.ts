/**
 * Browser entry: captures unhandled errors and promise rejections, plus explicit reports, and
 * sends only `{ errorType, location? }` batches to the App's relay route. It never reads an
 * error's message or stack, never calls `preventDefault` and never holds an ingestion key.
 */
import type { BrowserHandleState } from './browser-state'
import {
  BROWSER_INTAKE_MAX_REPORTS,
  type BrowserReport,
  classifyError,
  type ErrorType,
  isLocationId,
} from './index'

export interface CaptureEventTarget {
  addEventListener(type: string, listener: (event: Event) => void): void
  removeEventListener(type: string, listener: (event: Event) => void): void
}

export interface BrowserCaptureOptions {
  /**
   * Posts one JSON batch to the App's relay route and resolves with the HTTP status. The App
   * owns the URL, credentials and headers. A rejection counts as a failed delivery.
   */
  send: (body: string) => Promise<number>
  /** Defaults to `globalThis` (the window). */
  target?: CaptureEventTarget
  /** Delay before a queued batch is sent. Default 1000 ms. */
  flushDelayMs?: number
  /** Reports accepted per page lifetime. Default 20. */
  maxReportsPerPage?: number
  /** Reports accepted per error type and location per page lifetime. Default 3. */
  maxReportsPerSignature?: number
  /** Pause after the relay answers 429. Default 60,000 ms. */
  pauseMs?: number
}

export interface BrowserCapture {
  /** Report a handled error; `location` must be an identifier the server approves. */
  report(error: unknown, options?: { location?: string }): void
  /** Send queued reports now; never rejects. */
  flush(): Promise<void>
  /** Remove the listeners and drop queued reports. */
  teardown(): void
}

const installed = new WeakMap<object, BrowserCapture>()

/**
 * Install capture on `target`. A second call for the same target returns the active handle
 * without adding listeners; after `teardown` a new call installs afresh.
 */
export function installBrowserCapture(options: BrowserCaptureOptions): BrowserCapture {
  const target = options.target ?? (globalThis as unknown as CaptureEventTarget)
  const existing = installed.get(target)
  if (existing) return existing

  const flushDelayMs = options.flushDelayMs ?? 1000
  const maxPerPage = options.maxReportsPerPage ?? 20
  const maxPerSignature = options.maxReportsPerSignature ?? 3
  const pauseMs = options.pauseMs ?? 60_000

  let queue: BrowserReport[] = []
  const signatures = new Map<string, number>()
  let accepted = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let pausedUntil = 0
  let state: BrowserHandleState = 'active'
  let flushing: Promise<void> | null = null

  function enqueue(errorType: ErrorType, location: unknown): void {
    if (state !== 'active' || Date.now() < pausedUntil || accepted >= maxPerPage) return
    const report: BrowserReport = isLocationId(location) ? { errorType, location } : { errorType }
    const signature = `${errorType} ${report.location ?? ''}`
    const seen = signatures.get(signature) ?? 0
    if (seen >= maxPerSignature) return
    signatures.set(signature, seen + 1)
    accepted += 1
    queue.push(report)
    timer ??= setTimeout(() => {
      timer = undefined
      void flush()
    }, flushDelayMs)
  }

  /** Every send goes through here so the relay's answer is honored on every path. */
  async function sendBatch(batch: BrowserReport[]): Promise<void> {
    let status = 0
    try {
      status = await options.send(JSON.stringify({ reports: batch }))
    } catch {
      // A failed delivery drops this batch; it is never reported as an exception.
    }
    // A result that arrives after teardown must not touch a closed handle.
    if (state !== 'active') return
    if (status === 404) {
      // The relay is not configured on this deployment: stop for this page.
      state = 'disabled'
      queue = []
    } else if (status === 429) {
      pausedUntil = Date.now() + pauseMs
      queue = []
    }
  }

  async function drain(): Promise<void> {
    while (queue.length > 0 && state === 'active') {
      await sendBatch(queue.splice(0, BROWSER_INTAKE_MAX_REPORTS))
    }
  }

  function flush(): Promise<void> {
    clearTimeout(timer)
    timer = undefined
    flushing ??= drain().finally(() => {
      flushing = null
    })
    return flushing
  }

  // A listener that throws would raise another `error` event: every listener body is guarded.
  function guarded(run: () => void): void {
    try {
      run()
    } catch {
      // Capture must never become a source of errors.
    }
  }

  const onError = (event: Event) =>
    guarded(() => {
      const error = (event as ErrorEvent).error
      enqueue(error == null ? 'Opaque' : classifyError(error), undefined)
    })
  const onRejection = (event: Event) =>
    guarded(() => enqueue(classifyError((event as PromiseRejectionEvent).reason), undefined))
  /**
   * The page is leaving: start every queued batch now instead of waiting for a pending send,
   * so the App's keepalive transport can carry them past unload. A page restored from the
   * back/forward cache still applies each answer.
   */
  function sendQueuedNow(): void {
    clearTimeout(timer)
    timer = undefined
    while (queue.length > 0 && state === 'active') {
      void sendBatch(queue.splice(0, BROWSER_INTAKE_MAX_REPORTS))
    }
  }
  const onPageHide = () => guarded(sendQueuedNow)

  target.addEventListener('error', onError)
  target.addEventListener('unhandledrejection', onRejection)
  target.addEventListener('pagehide', onPageHide)

  const capture: BrowserCapture = {
    report: (error, reportOptions) =>
      guarded(() => enqueue(classifyError(error), reportOptions?.location)),
    flush,
    teardown() {
      if (state === 'closed') return
      state = 'closed'
      target.removeEventListener('error', onError)
      target.removeEventListener('unhandledrejection', onRejection)
      target.removeEventListener('pagehide', onPageHide)
      clearTimeout(timer)
      timer = undefined
      queue = []
      if (installed.get(target) === capture) installed.delete(target)
    },
  }
  installed.set(target, capture)
  return capture
}
