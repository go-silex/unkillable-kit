import { existsSync } from 'node:fs'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { KnipConfig } from 'knip'
import { loadKitApps } from './scripts/kit/lib/kit-apps.ts'

const { carried, omitted } = loadKitApps(dirname(fileURLToPath(import.meta.url)))
for (const app of ['example-web', 'example-api']) {
  if (omitted.includes(app))
    console.log(`knip: skipped workspace override for omitted Kit App ${app}`)
}

const config: KnipConfig = {
  // Workers runtime modules (`cloudflare:workers`, `cloudflare:workflows`) are not npm
  // packages: knip reads the scheme-stripped specifier as an undeclared dependency
  // `cloudflare`, and declaring the real npm SDK of that name would be wrong. Ignored for
  // EVERY workspace, product apps and packages included, so no product edit is needed.
  // knip 6.38 mechanism: a top-level list merges into the root workspace
  // (ConfigurationChief.getIgnores), and DependencyDeputy.handleIgnoredDependencies falls
  // back to the root manifest's list for an issue in any other workspace, including one
  // with its own literal `workspaces` key (which does not inherit per-key ignores).
  // The hint "Remove from ignoreDependencies" fires only if NO workspace imports a
  // Workers module (today apps/example-api does).
  ignoreDependencies: ['cloudflare'],
  // App stylesheets served unchanged from public/ (a licence notice must survive, and the
  // build strips every comment from bundled CSS) are loaded by an index.html <link>. Knip's
  // Vite plugin reads only <script> tags there, so it would report them as unused files.
  // ignoreFiles drops only that report; other issues found in such a file still surface.
  ignoreFiles: ['apps/*/public/**/*.css'],
  workspaces: {
    '.': {
      // Shell, workflow and spawn entrypoints Knip's script parser cannot see.
      // The Bun gate self-tests are discovered from their package.json scripts.
      // package.json exports of @kit/* stay entries via each workspace manifest — do not override those.
      entry: [
        // Only these Kit Apps import it; a Product omitting both still inherits it (ADR-0027).
        ...(['example-web', 'starter-web-shell'].every((app) => omitted.includes(app))
          ? ['packages/config/vite-web-identity.mts']
          : []),
        // Every generated Product runs its own copy; the Kit has none.
        ...(existsSync('config/product/identity/build.ts')
          ? ['config/product/identity/build.ts']
          : []),
        'commitlint.config.ts',
        'scripts/kit/actionlint-check.ts',
        'scripts/kit/cf-builds/require-bun-version.ts',
        'scripts/kit/cf-builds/require-deploy-sha.ts',
        'scripts/kit/check-deploy-cf-config.ts',
        'scripts/kit/configure-product-dependabot.cjs',
        'scripts/kit/configure-product-dependabot.ts',
        'scripts/kit/create-product.ts',
        'scripts/kit/create-product-templates.ts',
        'scripts/kit/deny-upstream-push.ts',
        'scripts/kit/kit-schema-sync.ts',
        'scripts/kit/product-identity.ts',
        'scripts/kit/lib/product-dependabot.ts',
        'scripts/kit/extract-compose-proof.ts',
        'scripts/kit/extract-residency.ts',
        'scripts/kit/lefthook-biome-staged.ts',
        'scripts/kit/lefthook-commit-msg.ts',
        'scripts/kit/lefthook-pre-commit.ts',
        'scripts/kit/pre-push-validate.ts',
        'scripts/kit/print-coverage-summary.ts',
        'scripts/kit/resolve-tree-identity.ts',
        'scripts/kit/root-gate-coverage-floors.ts',
        'scripts/kit/root-gate-coverage-weighted.ts',
        'scripts/kit/root-gate-coverage-weights-cli.ts',
        'scripts/kit/worktree-setup.ts',
        'scripts/kit/worktree-teardown.ts',
        'scripts/kit/record-merge-gate-transport.ts',
        'scripts/kit/lib/build-hoist-fixture.ts',
        'scripts/kit/lib/inject-lock-duplicate.ts',
        'scripts/kit/lib/materialize-memory-selftest.ts',
        'scripts/kit/lib/materialize-partial-clone-selftest.ts',
        'scripts/kit/lib/materialize-raw-paths-selftest.ts',
        'scripts/kit/lib/patch-materialize-fullbuf-mutant.ts',
      ],
      // @commitlint/cli is invoked by path from scripts/kit/lefthook-commit-msg.ts;
      // Knip's Lefthook plugin reads only lefthook.yml `run` strings, not that script.
      ignoreDependencies: ['@commitlint/cli'],
    },
    // scripts/kit/gallery loads each App's optional preview module through a computed path.
    // `entry` replaces Knip's default; keep its source pattern (the root one matches no App).
    'apps/*': {
      entry: [
        'src/{index,cli,main}.{js,mjs,cjs,jsx,ts,tsx,mts,cts}',
        'src/gallery.preview.{ts,tsx}',
      ],
    },
    ...(carried.includes('example-web') && {
      'apps/example-web': {
        // Public client types/constants for the flows console; call sites land with Roxabi/roxabi-boilerplate-cf#288.
        ignoreIssues: {
          'src/lib/flows.ts': ['exports', 'types'],
        },
        // Only the Kit-only browser journeys import it; a Product keeps the App without them.
        ...(!existsSync('apps/example-web/scripts/e2e-design-system.ts') && {
          ignoreDependencies: ['playwright-core'],
        }),
      },
    }),
    ...(carried.includes('example-api') && {
      'apps/example-api': {
        // ADR-0027 D6: root tooling loads these through computed paths.
        entry: ['src/app.ts', 'src/env.schema.ts', 'src/lib/openapi.ts'],
      },
    }),
    ...(omitted.includes('example-api') &&
      omitted.includes('starter-api') && {
        'packages/auth': {
          // Both consumers of this test helper are Kit APIs.
          entry: ['src/test/session-round-trips.ts'],
        },
      }),
    'packages/ui': {
      // Typecheck sentinel for `@/*` without baseUrl. Not a runtime export.
      entry: ['src/paths-smoke.ts'],
    },
  },
}

export default config
