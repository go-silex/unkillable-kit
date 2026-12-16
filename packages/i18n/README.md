# @kit/i18n

Locale engine and React adapter; it does not own application message catalogs.

## Entry points

- `@kit/i18n`: locale engine and locale helpers.
- `@kit/i18n/react`: React locale adapter.

## Composition

- Kit dependencies: none.
- Example consumers include `apps/example-api` and `apps/example-web`.
- Caller rules: [i18n standard](../../docs/kit/standards/stack.md#g-i18n-multilang).

## Display preferences

`resolveDisplayLocale(locales, defaultLocale, explicit, browserLanguages)` accepts
an exact stored locale first. Otherwise, it checks browser languages in order,
case-insensitively, trying each tag and its progressively less specific parents.
It never chooses a sibling locale. If none matches, it returns the Product default.

`createReactI18n` initializes from its storage key and browser languages, even
when storage is unavailable; server rendering uses the default. Its optional
`onLocaleChange` callback receives valid explicit selections only, not initial
resolution or invalid selections. Products may opt in to publishing selections.

`composeDisplayMessages(base, editableKeys, overrides)` composes flat string
catalogs. Only own string values for existing, explicitly editable keys replace
the base; missing, invalid and protected values retain the base wording. Products
own the editable key list and any persistence or publishing.

## Development

- Where to add: `src/index.ts` for locale logic; `src/react.ts` for the React adapter.
- Test: `bun run --filter @kit/i18n test`
- Typecheck: `bun run --filter @kit/i18n typecheck`
