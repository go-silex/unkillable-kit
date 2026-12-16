import { ThemeProvider } from '@kit/ui'
import { resolveVisualIdentity } from '@kit/ui/visual-identity'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router'
import type { ReactElement } from 'react'
import { renderToString } from 'react-dom/server'
import { identity, identityAssetUrl } from './identity/identity'
import stylesheet from './index.css?inline'
import { type Locale, LocaleProvider } from './messages'
import { LoginPage } from './pages/login'
import { ErrorPage, LoadingPage, NotFoundPage, SessionErrorPage } from './shell/state-pages'

// Read-only previews for the Kit surface gallery (scripts/kit/gallery), rendered once to static
// markup: no hydration, request, session or storage write. The gallery loads this module through
// this App's Vite configuration, so `stylesheet` is the App's own compiled CSS.

const { name, storageKeys: _storageKeys, ...layer } = identity
// The same resolution as scripts/web-identity.ts, which projects this identity into the build.
const visualIdentity = resolveVisualIdentity({ overrides: { ...layer, displayName: name } })

// The preview frame refuses network requests, so configured public/ images travel inline.
const publicImages = import.meta.glob<string>('../public/**/*.{svg,png,jpg,jpeg,webp,gif,ico}', {
  eager: true,
  query: '?inline',
  import: 'default',
})
const inlineAssets = Object.values(identity.assets ?? {}).flatMap((path) => {
  const file = publicImages[`../public/${path.replace(/^(?:\.\/|\/)/, '')}`]
  return path && file ? [[`src="${identityAssetUrl(path)}"`, `src="${file}"`] as const] : []
})

const noop = () => {}
const pages: [string, string, string, () => ReactElement][] = [
  ['sign-in', 'Sign-in', 'src/pages/login.tsx', LoginPage],
  ['loading', 'Loading', 'src/shell/state-pages.tsx', () => <LoadingPage />],
  [
    'session-error',
    'Session error',
    'src/shell/state-pages.tsx',
    () => <SessionErrorPage onRetry={noop} />,
  ],
  [
    'error',
    'Page error',
    'src/shell/state-pages.tsx',
    () => <ErrorPage error={new Error('synthetic')} reset={noop} />,
  ],
  ['not-found', 'Not found (empty state)', 'src/shell/state-pages.tsx', NotFoundPage],
]

/** The App reads its theme and language from stored display preferences, as in a browser. */
function withStoredPreferences<T>(locale: Locale, mode: 'light' | 'dark', render: () => T): T {
  const scope = globalThis as { window?: unknown }
  const previous = scope.window
  const stored: Record<string, string> = {
    [identity.storageKeys.locale]: locale,
    [identity.storageKeys.theme]: mode,
  }
  scope.window = {
    localStorage: { getItem: (key: string) => stored[key] ?? null },
    navigator: { languages: [locale] },
  }
  try {
    return render()
  } finally {
    scope.window = previous
  }
}

async function renderPage(Page: () => ReactElement, locale: Locale, mode: 'light' | 'dark') {
  const router = createRouter({
    routeTree: createRootRoute({ component: Page }),
    history: createMemoryHistory({ initialEntries: ['/'] }),
    isServer: true,
  })
  await router.load()
  const markup = withStoredPreferences(locale, mode, () =>
    renderToString(
      <ThemeProvider storageKey={identity.storageKeys.theme}>
        <LocaleProvider>
          <QueryClientProvider client={new QueryClient()}>
            <RouterProvider router={router} />
          </QueryClientProvider>
        </LocaleProvider>
      </ThemeProvider>,
    ),
  )
  const body = inlineAssets.reduce((html, [from, to]) => html.replaceAll(from, to), markup)
  return `<!doctype html>
<html lang="${locale}"${mode === 'dark' ? ' class="dark"' : ''}>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${name}</title></head>
<body><div id="root">${body}</div></body>
</html>`
}

export const galleryPreviews = pages.map(([id, title, source, Page]) => ({
  id,
  group: 'Web shell',
  title,
  source,
  note: 'Static markup: controls are inert and no API request is made.',
  render: async ({ locale, mode }: { locale: Locale; mode: 'light' | 'dark' }) => ({
    html: await renderPage(Page, locale, mode),
    stylesheet,
    identity: visualIdentity,
  }),
}))
