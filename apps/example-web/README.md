# @kit/example-web

This React frontend demonstrates kit composition; it is not a product template.
See [start a product](../../docs/kit/playbooks/start-product.md#architecture-default--compose-do-not-clone).

## Source map

- `src/routes/` and `src/components/`: screens and UI composition.
- `src/lib/`, `src/messages/`, `src/content/`: helpers and application content.
- `src/test/`: test support.
- `src/main.tsx` and `src/routeTree.tsx`: entry and routing.

## Composition

- Kit dependencies: `@kit/api-client`, `@kit/auth`, `@kit/flows`, `@kit/i18n`, `@kit/observability`, `@kit/types`, `@kit/ui`.
- Built with `VITE_OBSERVABILITY_CAPTURE=true`, `src/lib/observability.ts` captures unhandled
  errors and rejections, and the route error page reports its error with location
  `web.route-error`, through the API relay ([exception capture](../../docs/kit/observability.md#exception-capture)).
- Built with `VITE_OBSERVABILITY_TRACING=true`, `src/lib/tracing.ts` passes a browser tracer as
  the API client's `trace` option: API calls carry `traceparent` and their spans go to the API span relay
  ([request tracing](../../docs/kit/request-tracing.md)). The global `fetch` is untouched.
- This example is a deployable application, not a library.

Deleting an item retains the confirmation and item on failure, with error feedback. On success,
the confirmation closes after the item list refreshes.

## Visual Identity

`src/identity/identity.ts` supplies a synthetic name, a local logo and favicon, light and dark
tokens, and the existing browser storage keys. The document and mounted App consume the same
data. `src/index.css` keeps the styled Kit entry point; `src/identity/tokens.css` demonstrates
a local typography override without changing Kit CSS or loading a font from another origin.

### Web composition specimen

Open **Composition** in `/admin/design-system` with the local demo administrator. Home and
Work show the same synthetic records; either Visual Context works in light or dark mode.
Choose **Partial skin** to see which layout slots fall back to native themed primitives, or
**Native** to compare without overrides. The sample edits stay in the page.

The pinned source in `scripts/composition-skin/` is data. The App maps its binding IDs to
its own styles and passes the selected Visual Context to Kit primitives, including portalled
popups. Restart development or build with `VITE_EXAMPLE_WEB_SKIN=none` to omit the Skin
copy and serve only Native. This does not read the manifest or change the specimen's actions.

Focused Chromium proof: run the [full Kit suite](../../docs/kit/testing/ownership.md#browser-e2e)
command from the root with `E2E_COMPOSITION_ONLY=1`; optionally set
`E2E_COMPOSITION_SCREENSHOTS` to a directory for comparison captures. Repeat with
`VITE_EXAMPLE_WEB_SKIN=none` to exercise the build without the Skin.

### Surface gallery

**Surfaces** in `/admin/design-system` previews consent, local authorization errors and
transactional email from their Package renderers with synthetic data. It also shows the Kit's
synthetic Skin specimen, not a Product's Skin. `scripts/design-gallery.ts` collects them at build
time without loading other Apps, and the same journey checks it. The journey also runs
`bun run gallery --html` and opens a temporary page to recover an invalid fragment. For the
maintenance and web shell surfaces, run the root [surface gallery](../../scripts/kit/gallery/README.md).

## Local development

- Configure the API's `.dev.vars` first: see the [quickstart](../../README.md#quickstart).
- Run `@kit/example-api` on port 8787 for the development proxy; root `bun run dev` starts both apps.
- Start: `bun run --filter @kit/example-web dev`.
- Test: `bun run --filter @kit/example-web test`
- Typecheck: `bun run --filter @kit/example-web typecheck`

## Where to add

| To add                 | Edit                                                                                                                                                                                                                                  |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Page or route          | A route file in `src/routes/`, registered in `src/routeTree.tsx`. Error state: `StateBlock` with `apiErrorToMessage`, as in `src/routes/items.tsx`.                                                                                   |
| Navigation item        | `src/components/shell-nav.tsx`.                                                                                                                                                                                                       |
| Document title         | A pathname rule in `src/components/shell-title.ts`.                                                                                                                                                                                   |
| Command palette entry  | `src/components/shell-command-palette.tsx`.                                                                                                                                                                                           |
| API client call        | `src/lib/<feature>.ts` calling `apiFetch`, as in `src/lib/notes.ts`. `src/lib/api.ts` is the shared client and error-code map.                                                                                                        |
| UI component           | App composition in `src/components/`. Shared primitives come from `@kit/ui` ([UI kit](../../docs/kit/ui-kit.md)), not a local copy.                                                                                                   |
| FR/EN catalogue string | `src/messages/fr.ts` and `src/messages/en.ts`, wired in `src/lib/i18n.ts`.                                                                                                                                                            |
| Unit or component test | A colocated `*.test.tsx`. Support and the Vitest setup file are in `src/test/` (`src/test/setup.ts`). A translated API error: `src/routes/admin/flows.test.tsx` mocks a 403 with `createApiDispatcher` and expects `en.errForbidden`. |
| Browser journey        | Kit only: a script in `scripts/` (entry `scripts/e2e-design-system.ts`, root command `test:e2e:design-system`). A Product does not carry them.                                                                                        |
