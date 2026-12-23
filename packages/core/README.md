# @kit/core

Shared error, logging, parsing, cookie, pagination and civil-date helpers; it does not own product-specific error codes.

## Entry points

- `@kit/core`: errors, logger, parsing, RFC 6265bis `Cookie` header parsing, list pagination and civil-date helpers.

## Composition

- Kit dependencies: `@kit/types`.
- Example consumers include `packages/auth`, `packages/email`, `packages/mcp`, `packages/notifications`, `packages/ui`, and `apps/example-api`.
- Caller rules: [architecture decision](../../docs/kit/architecture/adr/0010-list-page-cursor-envelope.md).

## Civil dates

A civil date is an exact Gregorian `YYYY-MM-DD` string with a year from `0001` through `9999`. It is not a timestamp.

- `isCivilDate(value)` checks the shape and the actual calendar day, without coercion.
- `instantToCivilDate(epochMs, timeZone)` converts integer Unix epoch milliseconds to the date in a time zone supplied by the caller (for example, `Europe/Paris`). An invalid instant, unsupported or missing zone, or unrepresentable result throws `RangeError`.
- `addCivilDays(date, days)` adds a signed safe integer number of calendar days. Invalid input or a result outside the supported years throws `RangeError`. It does not add 24 hours to an instant and does not take a time zone.

Products choose their own calendars, time zones, scheduling offsets and horizons. For the
current French national holiday pattern, combine the eight fixed dates (January 1; May 1
and 8; July 14; August 15; November 1 and 11; December 25) with Gregorian Easter Sunday
plus 1, 39 and 50 civil days. For a Monday–Friday calendar, exclude Saturday, Sunday
and any date in that year's holiday set. Keep regional holidays, closures and rules
for counting or advancing working days with the caller. The Kit exports no holiday
calendar or working-day predicate and provides no country or time-zone default.

## Development

- Where to add: `src/errors.ts` for errors; `src/list-page.ts` for pagination.
- Test: `bun run --filter @kit/core test`
- Typecheck: `bun run --filter @kit/core typecheck`
