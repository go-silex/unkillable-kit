# @kit/example-web

This React frontend demonstrates kit composition; it is not a product template.
See [start a product](../../docs/kit/playbooks/start-product.md#architecture-default--compose-do-not-clone).

## Source map

- `src/routes/` and `src/components/`: screens and UI composition.
- `src/lib/`, `src/messages/`, `src/content/`: helpers and application content.
- `src/test/`: test support.
- `src/main.tsx` and `src/routeTree.tsx`: entry and routing.

## Composition

- Kit dependencies: `@kit/api-client`, `@kit/auth`, `@kit/flows`, `@kit/i18n`, `@kit/types`, `@kit/ui`.
- This example is a deployable application, not a library.

Deleting an item retains the confirmation and item on failure, with error feedback. On success,
the confirmation closes after the item list refreshes.

## Visual Identity

`src/identity/identity.ts` supplies a synthetic name, a local logo and favicon, light and dark
tokens, and the existing browser storage keys. The document and mounted App consume the same
data. `src/index.css` keeps the styled Kit entry point; `src/identity/tokens.css` demonstrates
a local typography override without changing Kit CSS or loading a font from another origin.

## Local development

- Configure the API's `.dev.vars` first: see the [quickstart](../../README.md#quickstart).
- Run `@kit/example-api` on port 8787 for the development proxy; root `bun run dev` starts both apps.
- Start: `bun run --filter @kit/example-web dev`.
- Test: `bun run --filter @kit/example-web test`
- Typecheck: `bun run --filter @kit/example-web typecheck`

## Where to add

- Routes: `src/routes/`; mount them in `src/routeTree.tsx`.
- Tests: `src/test/` and colocated tests in `src/`.
