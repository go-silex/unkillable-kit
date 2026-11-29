import { type ChangelogMessages, changelogMessages } from '@kit/i18n'
import { Badge, Card, CardContent, CardDescription, CardHeader } from '@kit/ui'
import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react'
import type { ChangelogMediaView, ChangelogView as ChangelogViewData } from '../view'
import { useChangelogAnchor } from './use-changelog-anchor'

type MessageOverrides = Partial<Omit<ChangelogMessages, 'categories'>> & {
  categories?: Partial<ChangelogMessages['categories']>
}

export type ChangelogViewProps = {
  view: ChangelogViewData
  messages?: MessageOverrides
  formatDate?: (isoDate: string, locale: string) => string
}

function createDateFormatter(locale: string) {
  let formatter: Intl.DateTimeFormat
  try {
    formatter = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeZone: 'UTC' })
  } catch {
    return (date: string) => date
  }
  return (date: string) => {
    const timestamp = Date.parse(date)
    return Number.isFinite(timestamp) ? formatter.format(timestamp) : date
  }
}

const reducedMotionQuery = '(prefers-reduced-motion: reduce)'

function allowsAutoplay() {
  return globalThis.matchMedia?.(reducedMotionQuery).matches === false
}

function subscribeToReducedMotion(onChange: () => void) {
  const preference = globalThis.matchMedia?.(reducedMotionQuery)
  preference?.addEventListener('change', onChange)
  return () => preference?.removeEventListener('change', onChange)
}

const mediaClass = 'max-h-64 w-full rounded-md border object-contain'

function ReleaseMedia({
  media,
  autoplay,
  unavailable,
}: {
  media: ChangelogMediaView
  autoplay: boolean
  unavailable: string
}) {
  const [failed, setFailed] = useState(false)
  const [nearViewport, setNearViewport] = useState(false)
  const videoRef = useRef<HTMLVideoElement>(null)

  useEffect(() => {
    const video = videoRef.current
    if (!video || failed) return
    if (!autoplay) {
      if (!video.paused) video.pause()
    }
    if (typeof IntersectionObserver === 'undefined') return

    const document = video.ownerDocument
    let visibleEnough = false
    let observing = true

    const syncPlayback = () => {
      if (!(observing && autoplay)) return
      if (visibleEnough && document.visibilityState === 'visible') {
        // Autoplay can still be denied by the browser.
        if (video.paused) void video.play().catch(() => {})
      } else if (!video.paused) {
        video.pause()
      }
    }

    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries.at(-1)
        if (!(observing && entry)) return
        if (entry.isIntersecting) setNearViewport(true)
        visibleEnough = entry.isIntersecting && entry.intersectionRatio >= 0.5
        syncPlayback()
      },
      { threshold: [0, 0.5] },
    )
    observer.observe(video)
    document.addEventListener('visibilitychange', syncPlayback)
    return () => {
      observing = false
      observer.disconnect()
      document.removeEventListener('visibilitychange', syncPlayback)
      if (!video.paused) video.pause()
    }
  }, [autoplay, failed])

  const onError = () => setFailed(true)
  if (failed) {
    return (
      <p className="rounded-md border border-dashed p-3 text-sm text-muted-foreground">
        {media.alt || unavailable}
      </p>
    )
  }
  if (media.kind === 'image') {
    return (
      <img
        src={media.url}
        alt={media.alt}
        loading="lazy"
        decoding="async"
        width={media.width}
        height={media.height}
        className={mediaClass}
        onError={onError}
      />
    )
  }
  return (
    <video
      ref={videoRef}
      src={media.url}
      controls
      muted
      loop
      playsInline
      preload={nearViewport ? 'metadata' : 'none'}
      poster={media.posterUrl}
      width={media.width}
      height={media.height}
      aria-label={media.alt}
      className={mediaClass}
      onError={onError}
    />
  )
}

export function ChangelogView({ view, messages, formatDate }: ChangelogViewProps) {
  const id = useId()
  const rootRef = useRef<HTMLDivElement>(null)
  const autoplay = useSyncExternalStore(subscribeToReducedMotion, allowsAutoplay, () => false)
  useChangelogAnchor(rootRef, view.releases)

  const labels = {
    ...changelogMessages,
    ...messages,
    categories: { ...changelogMessages.categories, ...messages?.categories },
  }
  if (view.releases.length === 0) {
    return <p className="text-sm text-muted-foreground">{labels.empty}</p>
  }

  const renderDate = formatDate
    ? (date: string) => formatDate(date, view.locale)
    : createDateFormatter(view.locale)

  return (
    <div className="mx-auto grid max-w-2xl gap-4" ref={rootRef}>
      <nav aria-label={labels.versions}>
        <ul className="flex flex-wrap gap-2">
          {view.releases.map((release) => (
            <li key={release.id}>
              <a
                className="rounded-md bg-muted px-2 py-0.5 font-mono text-xs text-muted-foreground hover:text-foreground hover:underline"
                href={`#${release.anchor}`}
              >
                v{release.version}
              </a>
            </li>
          ))}
        </ul>
      </nav>
      {view.releases.map((release) => {
        const titleId = `${id}-${release.anchor}`
        return (
          <section key={release.id} id={release.anchor} aria-labelledby={titleId}>
            <Card>
              <CardHeader className="gap-1">
                <div className="flex flex-wrap items-baseline gap-2">
                  <Badge variant="secondary" className="font-mono">
                    v{release.version}
                  </Badge>
                  <time className="text-xs text-muted-foreground" dateTime={release.date}>
                    {renderDate(release.date)}
                  </time>
                  {release.latest && <Badge>{labels.latest}</Badge>}
                </div>
                <h2 className="font-heading text-base leading-snug font-medium" id={titleId}>
                  {release.title}
                </h2>
                {release.summary && <CardDescription>{release.summary}</CardDescription>}
              </CardHeader>
              {(release.items.length > 0 || release.media.length > 0) && (
                <CardContent className="space-y-3">
                  {release.items.length > 0 && (
                    <ul className="list-disc space-y-1 pl-5 text-sm text-muted-foreground">
                      {release.items.map((item) => (
                        <li key={item.text}>
                          {item.category && (
                            <Badge variant="outline" className="mr-2">
                              {labels.categories[item.category]}
                            </Badge>
                          )}
                          {item.text}
                        </li>
                      ))}
                    </ul>
                  )}
                  {release.media.map((media) => (
                    <ReleaseMedia
                      key={media.url}
                      media={media}
                      autoplay={autoplay}
                      unavailable={labels.mediaUnavailable}
                    />
                  ))}
                </CardContent>
              )}
            </Card>
          </section>
        )
      })}
    </div>
  )
}
