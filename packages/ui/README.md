# @kit/ui

Shared shadcn Base UI primitives. Product branding does not live here.

## Entry points

- `@kit/ui`: components, hooks and theme helpers.
- `@kit/ui/styles.css` (alias `@kit/ui/globals.css`): shared styles, including Geist.
- `@kit/ui/base.css`: the same styles without Geist. System font stack.
- `@kit/ui/visual-identity`: build-time resolver and CSS projection. No React.
- `@kit/ui/display-preferences`: color mode and locale without React. See [standalone display preferences](#standalone-display-preferences).
- `@kit/ui/display-preferences/request`: HTTP resolver. No browser storage imports.

Depends on `@kit/i18n`. After editing the neutral identity, run `bun run --filter @kit/ui identity:generate`. Add a primitive with `bun run --filter @kit/ui ui:add <name>`. Do not keep generated Acme chrome such as `sidebar-07`; it is not this package's API.

## Theme

Wrap the App in `ThemeProvider` with an App-owned `storageKey`. `useTheme()` returns `light`, `dark` or `system`. Invalid or inaccessible storage uses `system`, which resolves to `defaultColorMode` (light) when the platform has no preference. Match `public/theme-boot.js` to the same key and rules.

## Standalone display preferences

`readBrowserDisplayPreferences(policy, storageKeys)` is a snapshot. Call it again to see later changes. Omit the keys when storage is not shared. Unavailable storage still allows reading browser preferences. An explicit `system` choice ignores an earlier fixed color mode.

`resolveRequestDisplayPreferences(request, policy)` uses `Accept-Language` and, when the client sends it, `Sec-CH-Prefers-Color-Scheme`. Without an appearance hint it uses the configured default. A document that ships both modes can still follow `prefers-color-scheme` when `theme` is `system`.

`createDisplayPreferenceCookies({ namespace, locales })` publishes only new explicit selections, as two HTTPS host-only cookies. Existing storage and automatic selections are not sent. Cookies are scoped to a host, not a port: use separate hostnames for isolated deployments. Disable shared caching on responses rendered from request preferences. Every choice is an untrusted display hint, not identity or authorization. Kit Apps do not enable this transport by default.

Use the resolved color mode to pick visual-identity tokens. Keep copy in the renderer's catalog.

## Typed visual identity

Precedence is neutral, then Skin, then Document, then local `overrides`. A missing property inherits its value and source. Colors are `#rrggbb`. For a semantic text and background pair, set both roles when one inherited role misses 4.5:1. The resolver reports that error and does not rewrite explicit values. `visualIdentityCss` emits custom properties on `:root` and mode changes on `.dark`. It loads no fonts and applies no component styles. Asset fields are local paths; the resolver does not open files.

## Product theme recipe

Do not edit `packages/ui` or Kit Apps for a Product brand. Put styles under `apps/<product>-web/src/`, assets under `public/`, and compositions under `src/components/`. That is an accepted design override and keeps `bun run zero-edit` ([product consumer contract](../../docs/kit/product-consumer-contract.md#design-overrides-accepted--no-exception-needed)).

A `--web-shell` app loads `@kit/ui/base.css`, the typed projection from `src/identity/identity.ts`, then `src/identity/tokens.css`. Redeclare tokens there: light values on `:root`, dark values on `.dark` (`--primary`, `--radius`, `--font-sans`, `--sidebar`). Import Product fonts from `index.css` before the projection and set `--font-sans` here to override typography. The same identity supplies the title, optional logo, favicon and storage keys. The build injects same-origin `/theme-boot.js`; do not copy the key into that script.

`create-product --web` starts without `@kit/ui`. Add the CSS entry in the Product repository before applying a brand.

## Components

Mount one `CommandPalette`. Source ids are unique per palette; command ids are unique per source. A command is a UI affordance, never authorization: hide what the role cannot use, and keep the API guards. Remount when the Organization changes. There is no ambient registry. `search` must honor its abort signal. `href` is a native link; modified clicks keep browser behavior. Cmd/Ctrl+K toggles from text fields unless `hotkey={false}`.

`LocaleSwitcher` renders nothing when only one locale is passed. `DatePicker` needs a `placeholder` from app i18n.

Unbounded catalogues use the cursor envelope `{ items, nextCursor, requestId }` ([ADR-0010](../../docs/kit/architecture/adr/0010-list-page-cursor-envelope.md)). A known-small dump is a documented exception, not the default.

## Development

- Where to add: `src/components/ui/` for components; `src/styles/` for styles; `src/theme.tsx` for themes.
- Test: `bun run --filter @kit/ui test`
- Typecheck: `bun run --filter @kit/ui typecheck`
