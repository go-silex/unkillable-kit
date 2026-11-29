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

Any R2 binding of the API App works; the media sit under one prefix (`changelog` below). A dedicated bucket is a Product choice. The guard only protects the media if the API is their only way out: keep the bucket private, with no public `r2.dev` URL or custom domain serving that prefix.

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
      summary: { fr: 'Les résultats arrivent pendant la saisie.', en: 'Results appear while you type.' },
      items: [
        { text: { fr: 'Résultats instantanés', en: 'Instant results' }, category: 'new' },
        { text: { fr: 'Filtres conservés', en: 'Filters are kept' }, category: 'fixed' },
      ],
      media: [{ key: '<sha256>.mp4', alt: { fr: 'Recherche en direct', en: 'Live search' }, poster: '<sha256>.png' }],
    },
  ],
})
```

Rules: release ids are lowercase slugs; versions are unique and give the anchor (`1.4.0` → `#v1-4-0`); dates are `YYYY-MM-DD`; the default locale has text for every title, summary, item and alt text, and within a release no two items show the same text in any locale (after fallback); media keys are `<sha256>.<gif|png|jpg|webp|mp4|webm>`; a poster is an image key on a video. Text is plain: no Markdown, no HTML. Releases are shown newest first (date, then id); the first one carries the "latest" badge. The returned catalog is a frozen copy: editing the input object afterwards changes nothing.

### 3. Mount the routes behind your guard

The list and the media must sit behind the same guard as the page. Use the most specific guard your App has; the reference uses the browser session.

```ts
import { changelogView } from '@kit/changelog'
import { serveChangelogMedia } from '@kit/changelog/server'
import { StorageClient } from '@kit/storage'
import { changelog } from '../changelog/catalog'

// In Hono, `/api/changelog/*` also matches `/api/changelog`: one registration guards both routes.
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

`serveChangelogMedia` serves only keys listed in the catalog: any other key is a 404 before any storage read, so a request never chooses a bucket key. `Content-Type` comes from the key's extension, never from the stored object. Responses carry `X-Content-Type-Options: nosniff`, `Content-Disposition: inline`, `Cache-Control: private, no-cache`, `ETag` and `Accept-Ranges: bytes`, and the handler answers `HEAD`, `If-None-Match` and single byte ranges on `GET` (video seeking needs them). `no-cache` lets the browser keep the bytes but makes it ask the API before each reuse, so a browser without a valid session cannot reuse them; an unchanged file costs a `304`. Media already on screen stay there until the page changes.

Declare the routes with `createRoute` if your App publishes an OpenAPI document; the reference does.

### 4. Render the page

Fetch the list with your API client, parse it with `changelogViewSchema`, and render `ChangelogView`. Pass the current locale as `?locale=`; an unknown locale falls back to the catalog default.

```tsx
import { changelogViewSchema } from '@kit/changelog'
import { ChangelogView } from '@kit/changelog/react'

const view = changelogViewSchema.parse(await apiFetch(`/api/changelog?locale=${locale}`))
return (
  <ChangelogView
    view={view}
    messages={{ versions: 'Versions', latest: 'Dernière version', categories: { new: 'Nouveau' } }}
  />
)
```

`messages` overrides any of the English defaults (`changelogMessages` in `@kit/i18n`: `versions`, `latest`, `empty`, `categories.new|improved|fixed`, `mediaUnavailable`); Example Web maps its flat catalog keys onto it. The App needs `@kit/changelog`, `@kit/ui` and `@kit/i18n`, React 19 and Tailwind v4 with the Kit UI theme, as Example Web has; Tailwind only scans the sources you list, so add the package to your App stylesheet:

```css
@source "../../../packages/changelog/src/react/**/*.{ts,tsx}";
```

The DTO's media URLs are API paths (`/api/changelog/media/<key>`). Join them to the same API base as the list request, as Example Web's `useChangelog` does: unchanged only when that base is empty, and with its path prefix when the API sits behind one (`/gateway`). When the API has its own origin (Example Web with `VITE_API_URL`), also allow that origin in `img-src` and `media-src` of the SPA's Content-Security-Policy. Media elements send cookies without CORS, so the session cookie must reach the API origin from the SPA: same-site origins work; a cross-site API needs a same-origin proxy for both routes.

### 5. Upload the media

```bash
bun run changelog:media -- --bucket <bucket-name> --remote --config apps/<product>-api/wrangler.toml [--env production] clips/search.mp4 clips/search-poster.png
```

The command never prompts. It checks every file before uploading any (a regular file of at most 50 MiB whose bytes match its extension), then uploads them one at a time: it reads each file again, refuses it if its SHA-256 changed since the check, and streams exactly those bytes to `wrangler r2 object put` at `<prefix>/<sha256>.<ext>`. It prints a `media` entry to paste per file (`{ key, alt: {} }`: fill the alt text, at least in the default locale; `defineChangelog` rejects it until then). `--json` prints one JSON array instead (`source`, `key`, `type`, `bytes`), `--dry-run` uploads nothing, and `--prefix` changes the prefix (`changelog` by default; lowercase letters, digits, `.`, `_`, `-` and `/`). Any usage error exits 2; any validation or upload failure exits 1.

`--config` is required: the App's `package.json` must declare `wrangler`, and the command runs that package from the App's own `node_modules`, the link Bun's isolated linker creates when it installs the App (never one from `PATH`, a global install, the workspace root or any other directory). The link must resolve inside the App, or inside the `node_modules` of the nearest `bun.lock` above the App when that lockfile lists the App as a workspace. The command runs from the directory of the canonical config path, under the `node` found on `PATH` as Wrangler's own launcher does. It exits 1 if Wrangler is not installed there or resolves elsewhere. With `--local`, objects land in that App's local state, where its `wrangler dev` reads them; `--persist-to <dir>` follows a custom `wrangler dev --persist-to`. With `--remote`, the command first asks Wrangler for the bucket's Basin Catalog status and refuses to upload if it is enabled or if the check fails (Wrangler's output is then shown on stderr), because Wrangler would otherwise force the write without asking.

Keep the source files outside the repository. Upload first, then deploy the catalog that references them: a deployed key without its object answers 404, and an open page shows the alt text until it is reloaded.

## Limits

- GIFs animate even under `prefers-reduced-motion`. Videos play only while visible and never under reduced motion. Prefer MP4 or WebM for anything longer than a few seconds.
- No unread state, notifications, feed, search or per-release page.
- Replacing a clip means uploading the new file and editing the catalog; the old object stays until you delete it (`wrangler r2 object delete`).

## Development

- Test: `bun run --filter @kit/changelog test`
- Typecheck: `bun run --filter @kit/changelog typecheck`
