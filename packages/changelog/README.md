# @kit/changelog

Release entries are source-controlled and validated. Media lives in the Product R2 bucket and is served by the Product API behind the Product's own guard. The Kit mounts no route and adds no table, binding or variable. A Product that does not import this package is unchanged.

Exports: `@kit/changelog` (`defineChangelog`, `changelogView`, `changelogViewSchema`, media helpers), `@kit/changelog/server` (`serveChangelogMedia`), `@kit/changelog/react` (`ChangelogView`).

`defineChangelog` throws `ChangelogCatalogError` listing every problem, so a test that imports the catalog fails closed. Release ids are lowercase slugs. Versions are unique; the page anchor is the version with non-alphanumerics turned into hyphens (`1.4.0` → `#v1-4-0`). Dates are `YYYY-MM-DD`. The default locale has text for every title, summary, item and alt. Within a release, no two items show the same text in any locale after fallback.

Mount the list and the media route behind the same guard as the page. In Hono, `/api/changelog/*` also matches `/api/changelog`. `serveChangelogMedia` returns 404 for a key absent from the catalog before any storage read, so a request never chooses a bucket key. `Content-Type` comes from the key extension, never the stored object. Responses set `X-Content-Type-Options: nosniff`. Declare the routes with `createRoute` when the App publishes OpenAPI.

Parse the list with `changelogViewSchema` and render `ChangelogView`. Unknown `?locale=` falls back to the catalog default. `messages` overrides the English defaults in `@kit/i18n` `changelogMessages`. Join media paths to the same API base as the list, including a path prefix such as `/gateway`. The page styles Kit classes only if the App scans `packages/changelog/src/react`.

```sh
bun run changelog:media -- --bucket <name> (--remote | --local) --config <app>/wrangler.toml [--env <env>] <file>…
```

The command never prompts. It checks every file before uploading any (regular file, at most 50 MiB, bytes match the extension), then re-reads each file and refuses it if the SHA-256 changed. `--config` is required; the command runs that App's own `wrangler`, not one from `PATH`. Keep source files outside the repository. Upload before deploying a catalog that names the keys. Replacing a clip means a new object plus a catalog edit; the old object stays until deleted.

GIFs animate even under `prefers-reduced-motion`. Videos play only while visible and never under reduced motion. No unread state, notifications, feed, search or per-release page.
