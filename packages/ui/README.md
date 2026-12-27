# @kit/ui

Reusable React components and styling; it does not own application-specific screens.

## Entry points

- `@kit/ui`: React components, hooks and theme helpers. Component names are this barrel (`src/index.ts`).
- `@kit/ui/styles.css`: shared global styles with Geist.
- `@kit/ui/globals.css`: alias for `@kit/ui/styles.css`.
- `@kit/ui/base.css`: the same shared styles without Geist; defaults to the system font stack.
- `@kit/ui/visual-identity`: typed build-time resolver and standalone CSS projection. This entry point imports no React or styles.
- `@kit/ui/display-preferences`: resolve color mode and locale in browser and HTTP documents without React; see [standalone display preferences](../../docs/kit/ui-kit.md#standalone-display-preferences).
- `@kit/ui/display-preferences/request`: HTTP resolver for Workers and other non-browser runtimes; no browser storage or cookie adapter imports.

## Usage rules

- `DatePicker`: due dates; pass `placeholder` from App i18n. It is a Kit composition (Popover + Calendar), not a base-nova registry item.
- `LocaleSwitcher`: auth chips, settings and the shell menu. Pass `locales` from `@kit/i18n`. It renders nothing for a single locale.
- `Combobox` (including `ComboboxChips`): multi-select, such as assignees.
- Show an undo action after a change with `UndoOfferProvider` and `useUndoOffer`, not a raw `toast` action: see [undo offers](../../docs/kit/ui-kit.md#undo-offers).
- `NavUser` is the footer user menu: pass `user`, optional `children` items and `onLogout`.
- Add more primitives via `bun run --filter @kit/ui ui:add <name>`. `bunx --bun shadcn@latest add sidebar-07` in `packages/ui` generates Acme chrome (`AppSidebar`, `NavMain`, `NavProjects`, `TeamSwitcher`); delete it after install: it is not `@kit/ui` API and must stay out.

## Composition

- Kit dependencies: `@kit/core`, `@kit/i18n`.
- Example consumers include `packages/auth` and `apps/example-web`.
- Caller rules: [UI kit contract](../../docs/kit/ui-kit.md).

## Development

- Where to add: `src/components/ui/` for components; `src/styles/` for styles; `src/theme.tsx` for themes.
- Test: `bun run --filter @kit/ui test`
- Typecheck: `bun run --filter @kit/ui typecheck`
- After changing the neutral identity, regenerate the checked-in CSS: `bun run --filter @kit/ui identity:generate`.
