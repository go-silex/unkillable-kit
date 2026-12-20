# @kit/core

Shared error, logging, parsing, pagination and civil-date helpers. It does not own product error codes. Export: `@kit/core`.

A civil date is an exact Gregorian `YYYY-MM-DD` string, years `0001`–`9999`, not a timestamp. `isCivilDate` does not coerce. `instantToCivilDate(epochMs, timeZone)` needs a caller-supplied zone and throws `RangeError` on an invalid instant, zone or result. `addCivilDays` adds calendar days, not 24-hour instants, and takes no time zone.

The Kit ships no holiday calendar, working-day predicate, country or time-zone default. Products own those rules. A Monday–Friday calendar excludes Saturday, Sunday and that year's holiday set.
