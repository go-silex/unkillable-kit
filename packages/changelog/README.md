# @kit/changelog

A changelog page whose GIFs, short videos and images live in the Product's own R2 bucket and are served by the Product API behind the Product's own guard. Release entries are source-controlled and validated; media files are uploaded, never committed.

## Entry points

- `@kit/changelog`: catalog types, `defineChangelog`, `changelogView` and `changelogViewSchema`, media helpers (type table, detection, content-addressed key). Isomorphic.
- `@kit/changelog/server`: `serveChangelogMedia`, the media handler for a Worker.
- `@kit/changelog/react`: `ChangelogView`, the page body.

The Kit mounts no route and adds no table, binding or variable. A Product that does not import this package is unchanged.

## Composition

The reference composition is `apps/example-api` (`src/changelog/catalog.ts`, `src/routes/changelog.ts`) and `apps/example-web` (`src/routes/changelog.tsx`).

### 1. Bind a bucket

Any R2 binding of the API App works; the media sit under one prefix (`changelog` below). A dedicated bucket is a Product choice.

```toml
[[r2_buckets]]
binding = "BUCKET"
bucket_name = "<product>-media"
```

### 2. Write the catalog

Keep the catalog in the API App, one module per release if you like. `defineChangelog` throws a `ChangelogCatalogError` listing every problem, so any test that imports the catalog fails on a bad entry.

```ts
import { defineChangelog } from '@kit/changelog'

export const changelog = defineChangelog({
  locales: ['fr', 'en'],
  defaultLocale: 'fr',
  releases: [
    {
      id: 'faster-search',
      version: '1.4.0',
      date: '2026-11-28',
      title: { fr: 'Recherche plus rapide', en: 'Faster search' },
      summary: { en: 'Results appear while you type.' },
      items: [
        { text: { fr: 'Résultats instantanés', en: 'Instant results' }, category: 'new' },
        { text: { fr: 'Filtres conservés', en: 'Filters are kept' }, category: 'fixed' },
      ],
      media: [{ key: '<sha256>.mp4', alt: { fr: 'Recherche en direct', en: 'Live search' }, poster: '<sha256>.png' }],
    },
  ],
})
```

Rules: release ids are lowercase slugs; versions are unique and give the anchor (`1.4.0` → `#v1-4-0`); dates are `YYYY-MM-DD`; the default locale has text for every title, summary, item and alt text; media keys are `<sha256>.<gif|png|jpg|webp|mp4|webm>`; a poster is an image key on a video. Text is plain: no Markdown, no HTML. Releases are shown newest first (date, then id); the first one carries the "latest" badge.

### 3. Mount the routes behind your guard

The list and the media must sit behind the same guard as the page. Use the most specific guard your App has; the reference uses the browser session.

```ts
import { changelogView } from '@kit/changelog'
import { serveChangelogMedia } from '@kit/changelog/server'
import { StorageClient } from '@kit/storage'
import { changelog } from '../changelog/catalog'

routes.use('/api/changelog', requireSession)
routes.use('/api/changelog/*', requireSession)

routes.get('/api/changelog', (c) => {
  c.header('Cache-Control', 'private, no-cache')
  return c.json(
    changelogView(changelog, {
      locale: c.req.query('locale'),
      mediaUrl: (key) => `/api/changelog/media/${key}`,
    }),
  )
})

routes.get('/api/changelog/media/:key', (c) =>
  serveChangelogMedia({
    request: c.req.raw,
    key: c.req.param('key'),
    catalog: changelog,
    storage: new StorageClient(c.env.BUCKET, 'changelog'),
  }),
)
```

`serveChangelogMedia` serves only keys listed in the catalog: any other key is a 404 before any storage read, so a request never chooses a bucket key. `Content-Type` comes from the key's extension, never from the stored object. Responses carry `X-Content-Type-Options: nosniff`, `Content-Disposition: inline`, `Cache-Control: private, max-age=31536000, immutable`, `ETag` and `Accept-Ranges: bytes`, and the handler answers `HEAD`, `If-None-Match` and single byte ranges (video seeking needs them). The long private cache is safe because a changed file gets a new key.

Declare the routes with `createRoute` if your App publishes an OpenAPI document; the reference does.

### 4. Render the page

Fetch the list with your API client, parse it with `changelogViewSchema`, and render `ChangelogView`. Pass the current locale as `?locale=`; an unknown locale falls back to the catalog default.

```tsx
import { changelogViewSchema } from '@kit/changelog'
import { ChangelogView } from '@kit/changelog/react'

const view = changelogViewSchema.parse(await apiFetch(`/api/changelog?locale=${locale}`))
return <ChangelogView view={view} messages={m.changelog} />
```

`messages` overrides the English defaults (`changelogMessages` in `@kit/i18n`). Tailwind v4 only scans the sources you list: add the package to your App stylesheet, as Example Web does.

```css
@source "../../../packages/changelog/src/react/**/*.{ts,tsx}";
```

Media URLs are relative, so the reference assumes the SPA and the API share an origin and the session cookie. With another topology, the cookie, CORS and Content-Security-Policy (`img-src` and `media-src` for the API origin) are the Product's to configure.

### 5. Upload the media

```bash
bun run changelog:media -- --bucket <bucket-name> --remote --config apps/<product>-api/wrangler.toml [--env production] clips/search.mp4 clips/search-poster.png
```

The command never prompts. It checks every file before uploading any (a regular file of at most 50 MiB whose bytes match its extension), stores each one at `<prefix>/<sha256>.<ext>` through Wrangler, and prints a `media` entry to paste per file. `--json` prints one JSON array instead (`source`, `key`, `type`, `bytes`), `--dry-run` uploads nothing, `--prefix` changes the prefix (`changelog` by default) and `--local` writes to Wrangler's local state for `wrangler dev`. Any usage error exits 2; any validation or upload failure exits 1.

Keep the source files outside the repository. Upload first, then deploy the catalog that references them: a deployed key without its object answers 404.

## Limits

- GIFs animate even under `prefers-reduced-motion`; videos do not autoplay there. Prefer MP4 or WebM for anything longer than a few seconds.
- No unread state, notifications, feed, search or per-release page.
- Replacing a clip means uploading the new file and editing the catalog; the old object stays until you delete it (`wrangler r2 object delete`).

## Development

- Test: `bun run --filter @kit/changelog test`
- Typecheck: `bun run --filter @kit/changelog typecheck`
