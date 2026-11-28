import { type ChangelogMessages, changelogMessages } from '@kit/i18n'
import { Badge, Card, CardContent, CardDescription, CardHeader } from '@kit/ui'
import { useEffect, useId, useRef, useState } from 'react'
import type { ChangelogMediaView, ChangelogView as ChangelogViewData } from '../view'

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

function allowsAutoplay() {
  const preference = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)')
  return preference?.matches === false
}

const mediaClass = 'max-h-64 w-full rounded-md border object-contain'
const anchorReleaseEvents = ['wheel', 'touchstart', 'keydown', 'pointerdown'] as const
const anchorSettleMs = 5_000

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
      src={media.url}
      controls
      muted
      loop
      playsInline
      preload="metadata"
      poster={media.posterUrl}
      width={media.width}
      height={media.height}
      aria-label={media.alt}
      autoPlay={autoplay}
      className={mediaClass}
      onError={onError}
    />
  )
}

export function ChangelogView({ view, messages, formatDate }: ChangelogViewProps) {
  const id = useId()
  const rootRef = useRef<HTMLDivElement>(null)
  const [autoplay] = useState(allowsAutoplay)

  useEffect(() => {
    const root = rootRef.current
    const hash = window.location.hash
    if (!(root && hash)) return

    let anchor: string
    try {
      anchor = decodeURIComponent(hash.slice(1))
    } catch {
      return
    }
    if (!view.releases.some((release) => release.anchor === anchor)) return

    const target = root.ownerDocument.getElementById(anchor)
    if (!(target && root.contains(target))) return
    target.scrollIntoView?.()
    if (typeof ResizeObserver === 'undefined') return

    // Media above the target can change its position after the first scroll.
    let following = true
    const observer = new ResizeObserver(() => {
      if (following) target.scrollIntoView?.()
    })
    const timer = window.setTimeout(stopFollowing, anchorSettleMs)

    function stopFollowing() {
      if (!following) return
      following = false
      observer.disconnect()
      window.clearTimeout(timer)
      for (const event of anchorReleaseEvents) {
        window.removeEventListener(event, stopFollowing, true)
      }
    }

    for (const event of anchorReleaseEvents) {
      window.addEventListener(event, stopFollowing, { capture: true, passive: true })
    }
    observer.observe(root)
    return stopFollowing
  }, [view])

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
