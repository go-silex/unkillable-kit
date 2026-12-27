# `@kit/ui` — kit surface

Shared **shadcn Base UI** primitives for Chemin A apps. Product branding does **not** live here.

## What it is

- Package: `packages/ui` → import `@kit/ui`.
- Styles: `@kit/ui/styles.css` (`@kit/ui/globals.css` alias) includes Geist.
- Catalog: `/admin/design-system` (platform session required).

## Theme

From `@kit/ui`, import `ThemeProvider`, `useTheme`, and `Theme`. Wrap the App with
`<ThemeProvider storageKey="kit.theme">` using an App-owned key. `useTheme()` returns `theme`
(`light`, `dark`, `system`), `setTheme`, and the resolved theme. The provider toggles root
`.dark` and tracks system changes in `system` mode. Invalid or inaccessible storage uses
`system`, which resolves to `defaultColorMode` (light by default) without a system preference.

The Example App’s `src/identity/theme-boot.ts` calls `applyBrowserThemeBoot(identity.storageKeys)`
from `@kit/ui/display-preferences`, and `packages/config/vite-web-identity.mts` emits
`/theme-boot.js` so the same key and theme rules apply before React mounts.

## Standalone display preferences

`@kit/ui/display-preferences` returns `{ theme, colorMode, locale }` without loading React,
styles, a session or a database. Supply the Product’s supported catalog keys, default locale
and optional default color mode. The explicit `system` choice ignores an earlier fixed color
mode: it uses the system appearance if available, then the Product’s default. An absent or
unsupported locale uses the first supported browser language, then the Product’s default.

- **Browser document:** call `readBrowserDisplayPreferences(policy, storageKeys)` with the
  same `theme` and `locale` keys as the App when they share an origin. Omit the keys when
  storage is not shared. This is a snapshot; call it again if the document needs to react to
  changes. Unavailable storage does not prevent reading browser preferences. For a parser-time
  theme boot script, call `applyBrowserThemeBoot(storageKeys)` to toggle `document.documentElement`’s
  `.dark` class before first paint.
- **HTTP document:** import `resolveRequestDisplayPreferences` from `@kit/ui/display-preferences/request`
  in Workers and other non-browser runtimes, then call it with `(request, policy)`. A fresh
  request can use `Accept-Language` and, when supplied, `Sec-CH-Prefers-Color-Scheme`.
  Without an appearance hint it resolves to the configured default. A document with both
  mode styles can use `prefers-color-scheme` when `theme` is `system`, including browsers
  that never send the hint.
- **Optional HTTP sharing:** create `createDisplayPreferenceCookies({ namespace, locales })`
  in both the App and the renderer with the same Product-owned namespace and catalog keys.
  Connect `onThemeChange={cookies.setTheme}` on `ThemeProvider` and
  `onLocaleChange: cookies.setLocale` in `createReactI18n`. Pass `cookies` as the third
  argument to `resolveRequestDisplayPreferences`. Only new explicit selections publish to
  the two HTTPS host-only cookies; existing browser storage and automatic selections are not
  sent to the server. Use the same HTTPS origin. Cookies are scoped to a host, not a port:
  use separate hostnames for isolated deployments. Disable shared caching for responses
  rendered with request preferences. Treat all choices as untrusted display hints, not identity
  or authorization. The Kit Apps do not enable this transport by default.

Use the resolved color mode to choose Visual Identity tokens; keep copy in the renderer’s
catalog. For flat catalogs, `composeDisplayMessages` from `@kit/i18n` applies only opted-in
keys and inherits the rest. The renderer owns the editable key list; keep required protocol
wording out of it.

## Typed visual identity

Use `@kit/ui/visual-identity` at build time when a renderer needs the same visual identity
as a UI surface but does not use React. Keep Skin and Document adapters in the caller;
this interface takes normalized TypeScript data, not a document or file format.

```ts
import { resolveVisualIdentity, visualIdentityCss } from '@kit/ui/visual-identity'

const identity = resolveVisualIdentity({
  document: {
    displayName: 'Northstar',
    modes: { light: { colors: { accent: '#eaf2ff' } } },
  },
})

const css = visualIdentityCss(identity)
const source = identity.provenance['modes.light.colors.accent'] // 'document'
```

- Precedence is neutral → Skin → Document → local `overrides`. A missing or `undefined`
  property inherits its value and source. Select a named `context` to apply the matching
  `contexts` patch inside each layer, before moving to the next layer. The result always
  includes both color modes.
- Asset references describe local `logo` and `icon` paths; the resolver does not open or
  embed files. Typography takes ordered family names. Spacing, base radius and shadow lengths
  are numbers in `rem`; density is a unitless scale.
- Specify colors as `#rrggbb`. For semantic text/background pairs, choose both roles so
  they meet 4.5:1 where one inherited role does not suffice. The resolver reports errors
  without changing explicit values. The inherited neutral light muted pair is retained for
  visual compatibility; changing either role requires the pair to pass.
- The CSS projection emits custom properties on `:root` and mode changes on `.dark`. It loads
  no fonts and applies no component styles. Use the plain result or its CSS projection
  with the renderer's own assets and layout.
- The Kit styles consume the checked-in neutral CSS projection. When editing its typed
  defaults, run `bun run --filter @kit/ui identity:generate`. Keep using the existing CSS
  entry points in Apps.

### Surface gallery

`bun run gallery` writes a local, read-only page that previews consent, local authorization
errors, transactional email and the opted-in App surfaces. It shows each mode, locale and visual
context, and which identity properties fall back to neutral. It also writes
`.gallery/guidance.md`, the same resolved values, slots and components for coding agents. See the
[surface gallery](../../scripts/kit/gallery/README.md).

## Zero-edit / product brand

### Product theme recipe

The Kit is visually neutral: `@kit/ui` ships no brand or brand preset. A Product owns its
identity. Put styles under `apps/<product>-web/src/`, assets under its `public/`, and component
compositions under its `src/components/`; do not edit `packages/ui` or Kit Apps. These are
[accepted design overrides](product-consumer-contract.md#design-overrides-accepted--no-exception-needed),
so they need no exception and preserve `bun run zero-edit`.

#### Freshly generated web App

The web App made by `create-product --web` starts without `@kit/ui` or Tailwind. In the
Product repository, set up the Product App before applying the CSS below. The App made by
`create-product --web-shell` already has this setup: its `src/index.css` loads
`@kit/ui/base.css`, the typed projection from `src/identity/identity.ts`, then
`src/identity/tokens.css` for local overrides. Both Apps read the Product's
[common identity](playbooks/design-document.md#product-identity): prefer it for values that
other surfaces share. The same identity supplies the initial
title, optional logo and favicon, and browser storage keys. The build supplies the
same-origin `/theme-boot.js` script; the key does not need to be copied into it.

1. Add dependencies in `apps/<product>-web/package.json`. Use the current Example App's
   `@tailwindcss/vite` range; at this Kit revision:

   ```bash
   cd apps/<product>-web
   bun add '@kit/ui@workspace:*'
   bun add -d '@tailwindcss/vite@^4.3.5'
   ```

2. In the Product App's `vite.config.ts`, import `tailwindcss` from `@tailwindcss/vite` and
   add `tailwindcss()` to `plugins` alongside `react()`, as the Example App does. Do not add
   `tailwindcss` to the App manifest: the Kit UI Package imports it.
3. In `src/main.tsx`, replace the `./style.css` import with `./index.css`. Copy any desired
   layout rules from `style.css` into Product component CSS, but remove its hard-coded body
   font, text color and background: they would override the theme tokens. Delete `src/style.css`
   after moving any wanted rules so it is not left as an unused file. Move the
   `./identity/visual-identity.generated.css` import from `src/main.tsx` to `src/index.css`, after
   the base and before Product tokens.
4. For light/dark switching, import `ThemeProvider` from `@kit/ui` and wrap the App with it,
   using a Product-owned `storageKey`. Keep any pre-React boot script aligned with that key.

The App manifest is Product-owned; the root `bun.lock` is shared. Review and commit the
manifest and the entire lock diff, preserving other workspaces' ranges and resolutions. From the
repository root, run `bun run zero-edit`, `bun run lock-ranges:check` and a frozen install; follow the
[dependency ownership and admission procedure](security-dependabot.md#kit-and-product-ownership)
for whole-lock review, the dependency guard and normal authorization. New resolutions must obey
the [age policy](security-dependabot.md#young-version-exemptions); never bypass it.

Import the base, optional Product fonts, Product tokens, then Product component styles in the
App's CSS entry point. Use a Tailwind-enabled build, as in the Example App. `@kit/ui/base.css`
uses system fonts; unlike `@kit/ui/styles.css` (also exported as `@kit/ui/globals.css`), it
does not load Geist.

```css
/* apps/<product>-web/src/index.css */
@import "@kit/ui/base.css";
@import "./theme/product-fonts.css"; /* optional */
@import "./theme/product-tokens.css";
@import "./theme/product-components.css";

@source "../../../packages/ui/src/**/*.{ts,tsx}";
@source "./**/*.{ts,tsx}";
```

Create the optional font and component files in the Product App or omit their imports. Set
`--font-sans` on `:root`; headings follow it. Define light values on `:root` and dark values on
`.dark`, the class controlled by `ThemeProvider` above. A Product may retain any neutral Kit
defaults it does not override.

| Identity surface   | Kit tokens to consider                                                                                                                                            |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Page and surfaces  | `--background`, `--foreground`, `--card`, `--card-foreground`, `--popover`, `--popover-foreground`, `--overlay`                                                   |
| Actions and states | `--primary`, `--primary-foreground`, `--secondary`, `--secondary-foreground`, `--accent`, `--accent-foreground`, `--muted`, `--muted-foreground`, `--destructive` |
| Controls and focus | `--border`, `--input`, `--ring`; sidebar focus uses `--sidebar-ring`                                                                                              |
| Sidebar            | `--sidebar`, `--sidebar-foreground`, `--sidebar-primary`, `--sidebar-primary-foreground`, `--sidebar-accent`, `--sidebar-accent-foreground`, `--sidebar-border`   |
| Charts             | `--chart-1` through `--chart-5`                                                                                                                                   |
| Shape and type     | `--radius` (derived sizes follow it), `--font-sans`                                                                                                               |

#### Worked palette

This sample is documentation only, not a Kit preset. Save it as
`apps/<product>-web/src/theme/product-tokens.css`:

```css
:root {
  --font-sans: Georgia, serif;
  --radius: 0.875rem;
  --background: #f7f8fa;
  --foreground: #17212b;
  --primary: #1d4ed8;
  --primary-foreground: #ffffff;
  --ring: #000000;
  --sidebar-ring: #000000;
  --chart-1: #1d4ed8;
  --chart-2: #0f766e;
  --chart-3: #7e22ce;
  --chart-4: #b45309;
  --chart-5: #be123c;
}

.dark {
  --background: #111827;
  --foreground: #eef2ff;
  --primary: #93c5fd;
  --primary-foreground: #111827;
  --ring: #ffffff;
  --sidebar-ring: #ffffff;
  --chart-1: #93c5fd;
  --chart-2: #5eead4;
  --chart-3: #d8b4fe;
  --chart-4: #fcd34d;
  --chart-5: #fda4af;
}
```

The shared font and radius apply in both modes. WCAG 2.2 relative-luminance contrast for
`--foreground` against `--background` is **15.33:1** in light and **15.86:1** in dark
(minimum 4.5:1 for normal text). Many Kit controls use `--ring` at 50% opacity: composited
over the page background, its contrast is **3.92:1** in light and **5.25:1** in dark
(minimum 3:1 for a focus indicator against adjacent colors). The opaque sidebar ring must
also be checked against the actual sidebar surface. These figures cover only the stated
pairs: check every text, chart and focus state against its actual adjacent surface, including
transparency, and check focus visibility and area in the finished Product.

#### Bridge an external design system

Import the external system's CSS before the Product bridge, then map its light and dark values
to Kit's semantic tokens. The bridge and any vendor integration belong to the Product App:

```css
@import "@kit/ui/base.css";
@import "./theme/external-tokens.css";
@import "./theme/kit-bridge.css";
@import "./theme/product-components.css";
```

```css
/* kit-bridge.css: external names are illustrative */
:root {
  --background: var(--ds-surface-light);
  --foreground: var(--ds-text-light);
  --primary: var(--ds-action-light);
  --ring: var(--ds-focus-light);
  --radius: var(--ds-radius);
  --font-sans: var(--ds-font);
}
.dark {
  --background: var(--ds-surface-dark);
  --foreground: var(--ds-text-dark);
  --primary: var(--ds-action-dark);
  --ring: var(--ds-focus-dark);
}
```

Map the remaining foreground, sidebar and chart tokens as needed; validate actual rendered
contrast for each mode rather than assuming the external system's token names guarantee it.

Modal backdrops: set `--overlay` on `:root` and `.dark` (default 10% black). On `ui:add`, keep `bg-overlay` in `dialog.tsx`, `alert-dialog.tsx`, and `sheet.tsx`.

Keep branding and shells in the App; release notes use `@kit/changelog` behind App-owned routes.

## Conventions for example-web

- Destructive confirmation: `AlertDialog`, not `window.confirm`.
- Empty lists: `Empty` with `EmptyHeader`, `EmptyMedia` and `EmptyTitle`.
- Selects: Base UI `Select` with `items`, not native `<select>`.
- Forms: TanStack Form, Zod (`lib/schemas.ts`) and Kit `Field`.
- Create from the owning screen in an overlay, never a standalone create screen. Use a Dialog for
  short forms, a Sheet for long forms, and a Popover only for tiny anchored actions. Exceptions:
  public sign-up, emailed invitation acceptance, and immediate actions.
- i18n: App catalogs (`src/messages/*`); `LocaleSwitcher` uses `createI18n` locales and hides for one locale.
- Local D1 seed: `bun run db:seed` after `db:migrate`; reapplies SQL only if `d1_migrations` is missing.

## Exports

Component inventory: [`packages/ui/package.json`](../../packages/ui/package.json) `exports` and the [`src/index.ts`](../../packages/ui/src/index.ts) barrel. Usage rules for those exports follow.

`FieldControl` pairs a label with a single control. Spread the attributes given to its child on the
focusable element, for example `{(control) => <Input {...control} name="title" />}`. `id` names the
control and defaults to a generated one. `error` replaces `hint` and marks the control invalid.
Compose `Field` directly when the hint and the error must both stay visible.

`StateBlock` accepts `state` (`loading`, `empty`, `error`, `forbidden`), App-owned `title`,
optional `description`, `icon` and `action`. Error text uses an assertive alert separate
from the action.
Keep `StateRegion` mounted around the table and its replacement `StateBlock`. Pass an App
`label` and a text `announcement` for loading, empty and forbidden states (otherwise `''`).
Only the sibling `StateAnnouncement` stays live under a modal; controls added on refresh
stay hidden from assistive technology until close. Keep explicit `aria-live` regions outside
the replaceable content. `SortableTableHead` uses the implicit polite `status` role there.
For error blocks, `announce={false}` suppresses their alert when the App provides its own.
`SortableTableHead` accepts `direction`, `onSort`, `sortHint` and an App-localized
`announcement` that changes with the sort; set `primary={false}` on secondary sorted columns
and include their priority in the announcement. Use `TableHead` for unsortable columns.
Use `ActivatableTableRow` (same props as `TableRow`) when a click on a row opens it. Render the
row's main control in a cell, an `<a href>` or `<button>`, and mark it `data-row-action`: a click
elsewhere on the row goes to that control with its keys, `detail` and position. Keyboard and
screen reader users use the control, so give the row no `tabIndex`, role or key handler. The row
ignores clicks on other controls (disabled ones included) and labels, in cells with a checkbox, inside portalled menus and
dialogs, and a plain click that ends a text selection. `preventDefault()` in the row `onClick` stops
the forward; `onClick` also receives the clicks that bubble from controls, the forwarded one included.
`SegmentedControl` takes a group `label`, `items`, `value` and `onValueChange`; it keeps
one selection and supports arrow-key focus. Optional `onReselect(value)` runs when the selected
segment is activated again, without clearing it. All text is supplied by the App.
Existing `Empty`, `AlertDialog`, `TableHead` and `ToggleGroup` remain available for other compositions.
`Tabs` + `TabsList` + `TabsTrigger` + `TabsContent` switch local panels.
Set `activateOnFocus={false}` on `TabsList` for manual activation.
Pass App i18n labels: `PasswordInput` `showPasswordLabel`/`hidePasswordLabel`; `DialogContent`, `DialogFooter`, `SheetContent` `closeLabel`; `Sidebar` `mobileTitle`/`mobileDescription`; `SidebarTrigger`, `SidebarRail` `toggleLabel`.

### Undo offers

An undo offer is a toast with one undo button, shown after a successful change. Wrap the existing
`Toaster` and the callers in one `UndoOfferProvider`, then call the function from `useUndoOffer`:

```tsx
<UndoOfferProvider accountId={account.id} organizationId={organization.id}>
  <Routes />
  <Toaster />
</UndoOfferProvider>
```

```tsx
const offerUndo = useUndoOffer()

async function rename(next: string) {
  const previous = title
  await saveTitle(next)
  offerUndo(t('title.saved'), { label: t('undo'), onUndo: () => saveTitle(previous) })
}
```

- An offer lasts eight active seconds. The clock pauses while the card is hovered, contains
  keyboard focus or is hidden by the toast stack, and while the document is hidden. It resumes
  with the remaining time once no reason to pause is left. An offer hidden by the stack ignores
  activation, even if its button still has focus, until it shows again.
- `onUndo` runs at most once. Expiry, the close button, a swipe, `toast.dismiss` and the function
  returned by `offerUndo` close the offer without running it. Offers are independent.
- Changing `accountId` or `organizationId`, or removing the `Toaster`, retires every open offer for
  good. Returning to the same Organization or mounting another `Toaster` does not bring it back.
- `offerUndo` belongs to the render that returned it. Keep the one read before the save, as the
  closure above does: if the scope changed meanwhile, it shows nothing. Do not read it from a
  "latest value" ref. A library that swaps in the latest callback while an operation runs, such as
  the `onSuccess` option of a TanStack Query `useMutation`, needs the function carried from the
  start, for example `onMutate: () => ({ offerUndo })`, then `context.offerUndo` in `onSuccess`.
- With no `Toaster` inside the provider, `offerUndo` shows nothing. A `Toaster` with an `id` does
  not host offers.
- The App owns the text, styling options, inverse operation, its authorization, its errors and any
  persistence. Handle a rejection inside `onUndo`. Use `toast` for every other notification.

### Confirmations and forms

Choose one owner for completion. Both confirmations take `open`, `onOpenChange`, `title`,
`description`, `onConfirm` and App-localized `labels` (`confirm`, `cancel`, `pending`).

- `ConfirmationDialog` waits for the promise returned by `onConfirm`, blocks dismissal
  while waiting and closes on success. A rejection calls `onError` and keeps the dialog open;
  `onError` also runs if the App closed the dialog first.
- `ConfirmationPrompt` requests the action without closing. Use it when the App tracks the
  operation itself: pass `pending` and close on the appropriate result. `labels.pending` is
  optional. `dismissWhilePending` allows Cancel and Escape without cancelling the operation.
  If another prompt can open before completion, apply the result only to its original request.
  Destructive prompts focus Cancel first. Set `destructive={false}` to focus the enabled action.

While pending, locked buttons stay focusable but do nothing. Check
`aria-disabled` rather than the native `disabled` property. Pass `returnFocusRef` with
a connected fallback when the action can remove the opener, or at the control for the next step.

`DialogContent`, `SheetContent`, both confirmations and `FormOverlay` accept a portal
`container`. Omit it for normal portal placement. Pass `null` while waiting for a mount
point and then pass the element. An overlay opened inside another one ignores it and follows
its parent, so assistive technology can still reach it.

For scoped styling, target the popup and its backdrop by `data-form-overlay` (`dialog`
or `sheet`) or `data-confirmation-prompt` (`destructive` or `default`). A nested prompt
can share its parent's backdrop. Within a form, `data-slot` identifies `form-overlay-body`,
`form-overlay-error` and `form-overlay-footer`. Bare dialogs and sheets do not opt in.

`FormOverlay` is a controlled Dialog (default) or Sheet. It focuses the first field on open and
confirms before discarding a dirty draft. While saving it keeps focus inside the overlay and locks
editing without omitting fields from `FormData`. On refusal it focuses the first invalid field, or
returns focus to the previous control. Pass the opener's `returnFocusRef` to restore focus on close
even if clicking it did not focus it. The App owns the draft and handles submit results, including
field errors and the form-level `error`. Use `confirmDiscard` to supply an App confirmation host
instead of the built-in AlertDialog.

Supply App i18n `labels`: `submit`, optional `pending`, `cancel`, `close`, `discardTitle`,
`discardDescription`, `discardConfirm`, and `discardKeep`.

### Tasks-related primitives (shadcn, 2026-08)

`DatePicker`, `LocaleSwitcher` and `Combobox` usage rules, and adding primitives: [`@kit/ui` usage rules](../../packages/ui/README.md#usage-rules).

### Command palette

`CommandPalette` and `CommandSource` come from the `@kit/ui` barrel ([`src/index.ts`](../../packages/ui/src/index.ts)). Mount one `CommandPalette` in the Product shell. `sources` is its
registration prop. Source IDs are unique per palette; command IDs per source.

```tsx
import { CommandPalette, type CommandSource } from '@kit/ui'

const sources = [
  {
    id: 'navigation',
    label: 'Navigation',
    commands: [{ id: 'home', label: 'Home', keywords: ['dashboard'], href: '/' }],
  },
] satisfies readonly CommandSource[]

export function ProductShell() {
  return <CommandPalette sources={sources} />
}
```

- A static `Command` has `id`, `label`, optional `keywords`, `icon` and `shortcut`
  (display only), and either `run` or `href`. All whitespace-separated terms must
  match the label or keywords, case-insensitively.
- `search(query, { signal })` receives the trimmed query (initially empty) after
  `debounceMs` (200 ms). Honor abort: close, query changes and removing or replacing
  the source's search callback cancel obsolete work. Unchanged searches survive
  other registration changes. Retry only reruns the failed source.
- `open` and `onOpenChange` support a Product-owned trigger. The default
  Cmd/Ctrl+K toggles from text fields too; pass `hotkey={false}` to opt out, or
  pass a predicate to match a different keyboard event. `href` uses a native link;
  an optional `onNavigate(href)` handles ordinary same-tab navigation. Modified
  clicks keep browser behavior.
- The combobox controls a grouped listbox. Up/Down stop at the ends; Home/End
  jump to first/last. Enter activates the option itself; Cmd/Ctrl+Enter opens its
  link in a new tab. Escape restores focus. A polite live region announces
  loading, counts, empty results and errors. Reduced motion disables animation.
- Override `messages` from `@kit/i18n`: `title`, `close`, `placeholder`, `results`,
  `group`, `empty`, `loading`, `error`, `retry`, `resultCount(count)`, `sourceStatus(label, status)`.
  Products supply source and command labels, keywords, and shortcut hints.

A command is a UI affordance, **never authorization**. Filter commands by the
applicable Organization Role or Platform Role; API guards still enforce access.
There is no ambient registry. Remount the palette when its Organization changes.
`example-web` registers navigation and cancelable notes search with links to exact rows.

### Sidebar 07 block (shadcn)

Installing `sidebar-07` and `NavUser`: [`@kit/ui` usage rules](../../packages/ui/README.md#usage-rules).

`example-web` composes `Sidebar` + `OrgSwitcher` + `NavUser`.

## TanStack (example-web)

| Package                   | Role in kit                                                      |
| ------------------------- | ---------------------------------------------------------------- |
| `@tanstack/react-router`  | SPA routes                                                       |
| `@tanstack/react-query`   | Server state                                                     |
| `@tanstack/react-form`    | Forms + Zod validators (login, notes, …)                         |
| `@tanstack/react-table`   | Headless tables (v9 `useTable`: notes list, design-system demo)  |
| `@tanstack/react-hotkeys` | Shortcuts (`HotkeysProvider` in `main.tsx`; notes `Mod+Shift+N`) |
| `@tanstack/markdown`      | Markdown render (`@tanstack/markdown/react` on note body)        |

### TanStack Table v9

The Example App follows the official [v8 → v9 migration guide](https://tanstack.com/table/latest/docs/framework/react/guide/migrating) without the deprecated `useLegacyTable` bridge.

- Declare `tableFeatures()` at module scope. `listTableFeatures` (`src/components/list-table.ts`)
  registers sorting, column and global filters, `text`/`alphanumeric` sort and `includesString`.
- Register named `filterFn`/`globalFilterFn` values, including the column's `'auto'` choice.
  Unregistered names warn only in development and skip filtering. Functions need no registration;
  `globalFilterFn: 'auto'` uses built-in `includesString`. Notes titles and both global filters
  use the registered `includesString`; the body and status filters pass functions.
- An unknown `sortFn` warns only in development and falls back. Auto `alphanumeric` uses a
  registered `text`, otherwise case-sensitive `basic`. The Example App registers both string sorts.
- Keep features, columns and fallback data stable: build `columnHelper.columns(...)` in
  `useMemo` and use a module constant for the notes fallback.
- Give each state slice one owner: table, React state (with `on<Slice>Change` when the table writes
  it), or atom. The table owns sorting; search and filter inputs own their own slices.
- Render via `FlexRender`; iterate `row.getAllCells()` unless `columnVisibilityFeature` is
  registered. `SortableTableHead` keeps `aria-sort` and a labelled sort button.

### List data shapes

| Data shape                                | Default                                                      |
| ----------------------------------------- | ------------------------------------------------------------ |
| Unbounded catalogue                       | Cursor envelope `{ items, nextCursor, requestId }`           |
| Small lookup or documented demo-size data | Known-small dump or hard cap                                 |
| Aggregate or insights                     | Server-side aggregate, not browser reduction over paged rows |

The notes dump is a documented demo-size exception. If it becomes an unbounded catalogue, migrate it to the cursor envelope. Contract and trade-offs: [ADR-0010](architecture/adr/0010-list-page-cursor-envelope.md).

## Related

- Stack: `AGENTS.md` § UI / packages · `.dev/stack.yml`
- Testing: design-system overlay e2e `bun run --filter @kit/example-web test:e2e:design-system` (API + web up)
