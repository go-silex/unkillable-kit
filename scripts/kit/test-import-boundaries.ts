import './lib/hermetic-git-preload'

import assert from 'node:assert/strict'
import { existsSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { hermeticGitEnv } from './lib/hermetic-git'
import { chomp, createSuite, run, tempDir } from './lib/self-test'

const scanner = join(import.meta.dir, 'check-import-boundaries.ts')
const config = join(import.meta.dir, '../../config/kit/bunfig.gates.toml')
assert.ok(existsSync(scanner), `missing ${scanner}`)
const env = hermeticGitEnv()
const identity = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid']

const suite = createSuite('CP-IMPORT self-test')

function scan(root: string) {
  const { code, stdout } = run('bun', ['--no-env-file', `--config=${config}`, 'run', scanner], {
    env: { ...env, IMPORT_BOUNDARY_ROOT: root },
    mergeOutput: true,
  })
  return { code, output: chomp(stdout) }
}

function assertCase(name: string, expected: number, root: string, marker?: string) {
  suite.test(name, () => {
    const { code, output } = scan(root)
    assert.equal(code, expected, output)
    // Evaluate the BRE-compatible markers one LF-delimited line at a time, as grep did.
    if (marker) {
      const pattern = new RegExp(marker, 'su')
      assert.ok(
        output.split('\n').some((line) => pattern.test(line)),
        `expected ${marker}\n${output}`,
      )
    }
  })
}

function git(tree: string, ...args: string[]) {
  const { code, stdout, stderr } = run('git', args, { cwd: tree, env })
  assert.equal(code, 0, stderr)
  return chomp(stdout)
}

function put(base: string, relativePath: string, contents: string) {
  const path = join(base, relativePath)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, contents)
}

function seedWorkspace(base: string) {
  put(base, 'packages/core/package.json', '{ "name": "@kit/core", "private": true }\n')
  put(base, 'apps/example-web/package.json', '{ "name": "@kit/example-web", "private": true }\n')
  put(base, 'apps/example-api/package.json', '{ "name": "@kit/example-api", "private": true }\n')
  put(base, 'packages/core/src/index.ts', 'export const ok = 1\n')
  put(base, 'apps/example-web/src/index.ts', 'export const web = 1\n')
  put(base, 'apps/example-api/src/index.ts', 'export const api = 1\n')
  put(base, 'config/kit/import-boundary-exemptions.txt', '# test exemptions\n')
  put(
    base,
    'config/kit/zero-edit-zones.json',
    '{ "protected_prefixes": ["packages/", "apps/example-api/", "apps/example-web/", "apps/mcp-example/", "apps/starter-api/"] }\n',
  )
  // The generated output the Kit's own .gitignore keeps untracked.
  put(base, '.gitignore', 'node_modules/\ndist/\ncoverage/\n.turbo/\n.wrangler/\n')
  // The gate lists files with Git; a user's ignore file must not change what a fixture holds.
  git(base, '-c', 'init.defaultBranch=main', 'init', '-q')
  git(base, 'config', 'core.excludesFile', '/dev/null')
}

console.log('== CP-IMPORT self-test ==')
const tmp = tempDir('cp-import-')
try {
  // --- clean tree → 0 ---
  const clean = join(tmp, 'clean')
  seedWorkspace(clean)
  assertCase('0 clean tree → 0', 0, clean)

  // --- R1 workspace packages → apps ---
  const r1 = join(tmp, 'r1')
  seedWorkspace(r1)
  put(r1, 'packages/core/src/bad-r1.ts', "import { api } from '@kit/example-api'\n")
  assertCase('1 R1 workspace packages→apps → 1', 1, r1, 'R1')
  const linkedFile = join(tmp, 'linked-file')
  seedWorkspace(linkedFile)
  put(linkedFile, 'shared/payload.txt', "import { api } from '@kit/example-api'\n")
  symlinkSync('../../../shared/payload.txt', join(linkedFile, 'packages/core/src/link.ts'))
  git(linkedFile, 'add', '--', 'packages/core/src/link.ts')
  assertCase('tracked file link is audited → 1', 1, linkedFile, '^R1 packages/core/src/link.ts:1')

  // --- R2 relative packages → apps ---
  const r2 = join(tmp, 'r2')
  seedWorkspace(r2)
  // packages/core/src → ../../../ = monorepo root
  put(
    r2,
    'packages/core/src/bad-r2.ts',
    "import { api } from '../../../apps/example-api/src/index'\n",
  )
  assertCase('2 R2 relative packages→apps → 1', 1, r2, 'R2')

  // --- R3 example-web → example-api (workspace) ---
  const r3 = join(tmp, 'r3')
  seedWorkspace(r3)
  put(r3, 'apps/example-web/src/bad-r3.ts', "import { api } from '@kit/example-api'\n")
  assertCase('3 R3 web→api → 1', 1, r3, 'R3')

  // --- R3 relative web → api ---
  const r3rel = join(tmp, 'r3rel')
  seedWorkspace(r3rel)
  put(
    r3rel,
    'apps/example-web/src/bad-r3-rel.ts',
    "import { api } from '../../example-api/src/index'\n",
  )
  assertCase('3b R3 relative web→api → 1', 1, r3rel, 'R3')

  // --- R4 cloudflare:workers / cloudflare:email forbidden in SPA apps ---
  const r4 = join(tmp, 'r4')
  seedWorkspace(r4)
  put(r4, 'apps/example-web/src/bad-r4.ts', "import { env } from 'cloudflare:workers'\n")
  assertCase('4 R4 example-web cloudflare:workers → 1', 1, r4, 'R4 apps/example-web/src/bad-r4.ts')

  for (const [label, app, spec] of [
    ['4c R4 starter-web cloudflare:workers → 1', 'starter-web', 'cloudflare:workers'],
    ['4d R4 starter-web-shell cloudflare:workers → 1', 'starter-web-shell', 'cloudflare:workers'],
    ['4e R4 starter-web-shell cloudflare:email → 1', 'starter-web-shell', 'cloudflare:email'],
    ['4f R4 product *-web cloudflare:workers → 1', 'acme-web', 'cloudflare:workers'],
  ] as const) {
    const dir = join(tmp, `r4-${app}-${spec.replace(':', '-')}`)
    seedWorkspace(dir)
    put(dir, `apps/${app}/package.json`, `{ "name": "@kit/${app}", "private": true }\n`)
    put(dir, `apps/${app}/src/bad-r4.ts`, `import { env } from '${spec}'\n`)
    assertCase(label, 1, dir, `^R4 apps/${app}/src/bad-r4.ts:1`)
  }

  // --- R4 skips *.test.* files in SPAs and allows Worker apps ---
  const r4ok = join(tmp, 'r4ok')
  seedWorkspace(r4ok)
  put(r4ok, 'apps/starter-web-shell/src/ok.test.ts', "import { env } from 'cloudflare:workers'\n")
  put(r4ok, 'apps/acme-web/src/ok.test.ts', "import { env } from 'cloudflare:workers'\n")
  put(r4ok, 'apps/starter-api/src/ok.ts', "import { env } from 'cloudflare:workers'\n")
  put(r4ok, 'apps/acme-api/src/ok.ts', "import { env } from 'cloudflare:workers'\n")
  put(r4ok, 'apps/starter-web-shell-worker/src/ok.ts', "import { env } from 'cloudflare:workers'\n")
  assertCase('4g R4 skips SPA *.test.* and allows non-SPA Workers → 0', 0, r4ok)

  // --- R5 example-api ↛ @kit/auth/react ---
  const r5 = join(tmp, 'r5')
  seedWorkspace(r5)
  put(
    r5,
    'apps/example-api/src/bad-auth-react.ts',
    "import { ForgotPasswordForm } from '@kit/auth/react'\n",
  )
  assertCase('5 R5 api→auth/react → 1', 1, r5, 'R5 apps/example-api')

  // --- R5 product Worker API ↛ @kit/auth/react ---
  const r5prod = join(tmp, 'r5prod')
  seedWorkspace(r5prod)
  put(r5prod, 'apps/product-api/package.json', '{ "name": "@acme/product-api", "private": true }\n')
  put(
    r5prod,
    'apps/product-api/src/bad-auth-react.ts',
    "import { ForgotPasswordForm } from '@kit/auth/react'\n",
  )
  assertCase('5b R5 product-api→auth/react → 1', 1, r5prod, 'R5 apps/product-api')

  // --- SPA product web MAY import @kit/auth/react ---
  const r5web = join(tmp, 'r5web')
  seedWorkspace(r5web)
  put(r5web, 'apps/product-web/package.json', '{ "name": "@acme/product-web", "private": true }\n')
  put(
    r5web,
    'apps/product-web/src/ok-auth-react.ts',
    "import { ForgotPasswordForm } from '@kit/auth/react'\n",
  )
  assertCase('5c product-web→auth/react allowed → 0', 0, r5web)

  // --- R5 non-web other-app (mcp / unnamed Worker) stays banned ---
  const r5mcp = join(tmp, 'r5mcp')
  seedWorkspace(r5mcp)
  put(r5mcp, 'apps/mcp-example/package.json', '{ "name": "@kit/mcp-example", "private": true }\n')
  put(
    r5mcp,
    'apps/mcp-example/src/bad-auth-react.ts',
    "import { ForgotPasswordForm } from '@kit/auth/react'\n",
  )
  assertCase('5d R5 mcp-example→auth/react → 1', 1, r5mcp, 'R5 apps/mcp-example')

  // --- R5 example-web, starter-web, starter-web-shell MAY import @kit/auth/react ---
  const r5exweb = join(tmp, 'r5exweb')
  seedWorkspace(r5exweb)
  put(
    r5exweb,
    'apps/example-web/src/ok-auth-react.ts',
    "import { ForgotPasswordForm } from '@kit/auth/react'\n",
  )
  assertCase('5e example-web→auth/react allowed → 0', 0, r5exweb)

  for (const [label, app] of [
    ['5f starter-web→auth/react allowed → 0', 'starter-web'],
    ['5g starter-web-shell→auth/react allowed → 0', 'starter-web-shell'],
  ] as const) {
    const dir = join(tmp, `r5-${app}`)
    seedWorkspace(dir)
    put(dir, `apps/${app}/package.json`, `{ "name": "@kit/${app}", "private": true }\n`)
    put(
      dir,
      `apps/${app}/src/ok-auth-react.ts`,
      "import { ForgotPasswordForm } from '@kit/auth/react'\n",
    )
    assertCase(label, 0, dir)
  }

  const r5prefix = join(tmp, 'r5prefix')
  seedWorkspace(r5prefix)
  put(
    r5prefix,
    'apps/starter-web-shell-worker/src/bad-auth-react.ts',
    "import { ForgotPasswordForm } from '@kit/auth/react'\n",
  )
  assertCase(
    '5h R5 starter-web-shell-worker→auth/react → 1',
    1,
    r5prefix,
    'R5 apps/starter-web-shell-worker',
  )

  // --- R6 only the hosted shell, auth internals, and tests may import hosted dispatch ---
  const r6 = join(tmp, 'r6')
  seedWorkspace(r6)
  put(r6, 'packages/auth/package.json', '{ "name": "@kit/auth" }\n')
  put(r6, 'packages/mcp/package.json', '{ "name": "@kit/mcp" }\n')
  put(r6, 'apps/acme-api/package.json', '{ "name": "@acme/api", "private": true }\n')
  const hostedImport = "import { createHostedDispatch } from '@kit/auth/hosted-dispatch'"
  put(r6, 'packages/auth/src/ok.ts', `${hostedImport}\n`)
  put(r6, 'packages/mcp/src/hosted/ok.ts', `${hostedImport}\n`)
  put(r6, 'apps/example-api/src/ok.test.ts', `${hostedImport}\n`)
  assertCase('R6 shell, auth internals and tests → 0', 0, r6)
  put(r6, 'packages/core/src/hosted.test-support.ts', `${hostedImport}\n`)
  put(r6, 'packages/core/src/consumer.test-support.ts', "import './hosted.test-support'\n")
  put(
    r6,
    'packages/core/package.json',
    String.raw`{
  "name": "@kit/core",
  "exports": {
    ".": "./src/index.ts",
    "./testing": {
      "import": { "node": "./src/index.ts", "default": "./src/hosted.test-support.ts" },
      "require": "./src/index.ts"
    }
  }
}
`,
  )
  put(r6, 'packages/core/src/alias-consumer.test-support.ts', "import '@kit/core/testing'\n")
  put(r6, 'apps/example-api/src/workspace-root.ts', "import '@kit/core'\n")
  assertCase('R6 shared test code outside MCP → 0', 0, r6)
  put(r6, 'packages/core/src/bad-test-support.ts', "import './hosted.test-support'\n")
  assertCase(
    'R6 production relative import of test support → 1',
    1,
    r6,
    'R6 packages/core/src/bad-test-support.ts',
  )
  put(
    r6,
    'apps/example-api/src/bad-test-support.ts',
    "import '@kit/core/src/hosted.test-support.ts'\n",
  )
  assertCase(
    'R6 production workspace import of test support → 1',
    1,
    r6,
    'R6 apps/example-api/src/bad-test-support.ts',
  )
  put(r6, 'apps/example-api/src/bad-test-support-export.ts', "import '@kit/core/testing'\n")
  assertCase(
    'R6 production import of conditional test support export → 1',
    1,
    r6,
    'R6 apps/example-api/src/bad-test-support-export.ts',
  )
  put(
    r6,
    'packages/core/package.json',
    '{ "name": "@kit/core", "exports": "./src/hosted.test-support.ts" }\n',
  )
  assertCase(
    'R6 production import of test support root export → 1',
    1,
    r6,
    'R6 apps/example-api/src/workspace-root.ts',
  )
  put(r6, 'packages/mcp/src/bad.ts', `${hostedImport}\n`)
  assertCase('R6 other MCP code → 1', 1, r6, 'R6 packages/mcp/src/bad.ts')
  put(r6, 'apps/example-web/src/bad.ts', `${hostedImport}\n`)
  assertCase('R6 SPA app → 1', 1, r6, 'R6 apps/example-web/src/bad.ts')
  put(r6, 'apps/acme-api/src/bad.ts', `${hostedImport}\n`)
  assertCase('R6 product app → 1', 1, r6, 'R6 apps/acme-api/src/bad.ts')
  put(
    r6,
    'config/product/import-boundary-exemptions.txt',
    'apps/acme-api/src/bad.ts  # cannot exempt hosted dispatch\n',
  )
  assertCase('R6 product exemption cannot bypass → 1', 1, r6, 'R6 apps/acme-api/src/bad.ts')
  for (const target of [
    'request/hosted-dispatch',
    'request/hosted-routes',
    'snapshot/hosted-principal',
    'request/request-authorization',
    'snapshot',
  ]) {
    put(r6, 'packages/core/src/bad-relative.ts', `import '../../auth/src/${target}'\n`)
    assertCase(
      `R6 package imports ${target} by relative path → 1`,
      1,
      r6,
      'R6 packages/core/src/bad-relative.ts',
    )
    put(
      r6,
      'apps/acme-api/src/bad-relative.ts',
      `import '../../../packages/auth/src/${target}.ts'\n`,
    )
    assertCase(
      `R6 app imports ${target}.ts by relative path → 1`,
      1,
      r6,
      'R6 apps/acme-api/src/bad-relative.ts',
    )
  }
  put(
    r6,
    'packages/mcp/src/hosted/bad-relative.ts',
    "import '../../../auth/src/request/hosted-dispatch'\n",
  )
  assertCase(
    'R6 hosted shell must use the package subpath → 1',
    1,
    r6,
    'R6 packages/mcp/src/hosted/bad-relative.ts',
  )

  // --- R6 resolves workspace export patterns, including shadowing and exclusions ---
  const r6pattern = join(tmp, 'r6pattern')
  seedWorkspace(r6pattern)
  put(
    r6pattern,
    'packages/core/package.json',
    String.raw`{
  "name": "@kit/core",
  "exports": {
    "./*": "./src/*.ts",
    "./by-suffix/*.entry": "./src/*.ts",
    "./tool/*": {
      "import": { "node": "./src/index.ts", "default": "./src/*.test-support.ts" },
      "require": "./src/index.ts"
    },
    "./tool/*-safe": "./src/index.ts",
    "./tool/internal/*": null,
    "./tool/exact": "./src/index.ts"
  }
}
`,
  )
  put(r6pattern, 'packages/core/src/hosted.test-support.ts', `${hostedImport}\n`)
  put(
    r6pattern,
    'packages/core/src/wildcard-consumer.test-support.ts',
    "import '@kit/core/tool/hosted'\n",
  )
  put(
    r6pattern,
    'apps/example-api/src/ok-wildcard.ts',
    String.raw`import '@kit/core/index'
import '@kit/core/tool/hosted-safe'
import '@kit/core/tool/internal/hosted'
import '@kit/core/tool/exact'
`,
  )
  assertCase('R6 normal wildcard targets, exclusions and test-code imports → 0', 0, r6pattern)
  put(r6pattern, 'apps/example-api/src/bad-wildcard.ts', "import '@kit/core/tool/hosted'\n")
  assertCase(
    'R6 production import of wildcard test support export → 1',
    1,
    r6pattern,
    'R6 apps/example-api/src/bad-wildcard.ts',
  )
  put(
    r6pattern,
    'apps/example-api/src/bad-wildcard-capture.ts',
    "import '@kit/core/by-suffix/hosted.test-support.entry'\n",
  )
  assertCase(
    'R6 wildcard substitution can produce a test support name → 1',
    1,
    r6pattern,
    'R6 apps/example-api/src/bad-wildcard-capture.ts',
  )

  // --- R1 via export … from (fromRe / re-export) ---
  const r1export = join(tmp, 'r1export')
  seedWorkspace(r1export)
  put(r1export, 'packages/core/src/bad-export.ts', "export { api } from '@kit/example-api'\n")
  assertCase('1b R1 export-from → 1', 1, r1export, 'R1')

  // --- R4 side-effect import '…' ---
  const r4side = join(tmp, 'r4side')
  seedWorkspace(r4side)
  put(r4side, 'apps/example-web/src/bad-r4-side.ts', "import 'cloudflare:workers'\n")
  assertCase('4b R4 side-effect import → 1', 1, r4side, 'R4')

  // --- R1 dynamic import() ---
  const r1dyn = join(tmp, 'r1dyn')
  seedWorkspace(r1dyn)
  put(r1dyn, 'packages/core/src/bad-dyn.ts', "const m = await import('@kit/example-api')\n")
  assertCase('1c R1 import() → 1', 1, r1dyn, 'R1')

  // --- R1 workspace with Vite query suffix (?raw) ---
  const r1query = join(tmp, 'r1query')
  seedWorkspace(r1query)
  put(r1query, 'packages/core/src/bad-query.ts', "import x from '@kit/example-api?raw'\n")
  assertCase('1d R1 workspace?raw → 1', 1, r1query, 'R1')

  // --- comment must NOT trip R1 (comment strip) ---
  const comment = join(tmp, 'comment')
  seedWorkspace(comment)
  put(comment, 'packages/core/src/ok-comment.ts', "// import { api } from '@kit/example-api'\n")
  assertCase('0b comment is not an edge → 0', 0, comment)

  // --- exemption without reason (missing #) → exit 2 ---
  const e2 = join(tmp, 'e2')
  seedWorkspace(e2)
  put(e2, 'packages/core/src/bad.ts', "import { api } from '@kit/example-api'\n")
  put(e2, 'config/kit/import-boundary-exemptions.txt', 'packages/core/src/bad.ts\n')
  assertCase('5 exemption without reason → 2', 2, e2, 'CONFIG')

  // --- exemption empty reason after # → exit 2 ---
  const e2b = join(tmp, 'e2b')
  seedWorkspace(e2b)
  put(e2b, 'packages/core/src/bad.ts', "import { api } from '@kit/example-api'\n")
  put(e2b, 'config/kit/import-boundary-exemptions.txt', 'packages/core/src/bad.ts  #\n')
  assertCase('5b exemption empty reason → 2', 2, e2b, 'CONFIG')

  // --- valid exemption suppresses R1 (paired: same tree without exemption would fail case 1) ---
  const ex = join(tmp, 'ex')
  seedWorkspace(ex)
  put(ex, 'packages/core/src/bad.ts', "import { api } from '@kit/example-api'\n")
  // without exemption → 1
  assertCase('6a before exemption → 1', 1, ex, 'R1')
  put(
    ex,
    'config/kit/import-boundary-exemptions.txt',
    'packages/core/src/bad.ts  # temporary plant — go-silex/silex-boilerplate#69\n',
  )
  assertCase('6b after exemption → 0', 0, ex)

  // --- product register: kit path refused ---
  const pkit = join(tmp, 'pkit')
  seedWorkspace(pkit)
  put(pkit, 'packages/core/src/bad.ts', "import { api } from '@kit/example-api'\n")
  put(
    pkit,
    'config/product/import-boundary-exemptions.txt',
    'packages/core/src/bad.ts  # product cannot exempt kit\n',
  )
  assertCase('7 product kit-path → 2', 2, pkit, 'not a product-app path')

  // --- product register: wildcard refused ---
  const pwild = join(tmp, 'pwild')
  seedWorkspace(pwild)
  put(pwild, 'config/product/import-boundary-exemptions.txt', 'apps/acme-web/**  # no\n')
  assertCase('8 product wildcard → 2', 2, pwild, 'wildcard')

  // --- product register: apply on product-api R5 and product-web R4 ---
  const papply = join(tmp, 'papply')
  seedWorkspace(papply)
  put(papply, 'apps/acme-api/package.json', '{ "name": "@acme/api", "private": true }\n')
  put(papply, 'apps/acme-api/src/bad.ts', "import { x } from '@kit/auth/react'\n")
  assertCase('9a product-api R5 before exemption → 1', 1, papply, 'R5')
  put(
    papply,
    'config/product/import-boundary-exemptions.txt',
    'apps/acme-api/src/bad.ts  # temporary dual-boot\n',
  )
  assertCase('9b product-api R5 after product exemption → 0', 0, papply)

  const papplyR4 = join(tmp, 'papply-r4')
  seedWorkspace(papplyR4)
  put(papplyR4, 'apps/acme-web/package.json', '{ "name": "@acme/web", "private": true }\n')
  put(papplyR4, 'apps/acme-web/src/bad.ts', "import { env } from 'cloudflare:workers'\n")
  assertCase('9e product-web R4 before exemption → 1', 1, papplyR4, 'R4 apps/acme-web/src/bad.ts')
  put(
    papplyR4,
    'config/product/import-boundary-exemptions.txt',
    'apps/acme-web/src/bad.ts  # temporary bridge\n',
  )
  assertCase('9f product-web R4 after product exemption → 0', 0, papplyR4)

  // --- product register: duplicate of a kit entry refused ---
  const pdupk = join(tmp, 'pdupk')
  seedWorkspace(pdupk)
  put(
    pdupk,
    'config/kit/import-boundary-exemptions.txt',
    'apps/acme-api/src/bad.ts  # kit-owned plant\n',
  )
  put(
    pdupk,
    'config/product/import-boundary-exemptions.txt',
    'apps/acme-api/src/bad.ts  # product copy\n',
  )
  assertCase('9c product duplicate of kit entry → 2', 2, pdupk, 'bad.ts — duplicate vs kit')

  // --- product register: repeated entry refused ---
  const pdup = join(tmp, 'pdup')
  seedWorkspace(pdup)
  put(
    pdup,
    'config/product/import-boundary-exemptions.txt',
    'apps/acme-api/src/bad.ts  # first\napps/acme-api/src/bad.ts  # second\n',
  )
  assertCase('9d product repeated entry → 2', 2, pdup, 'bad.ts — duplicate$')

  // --- product file absent is OK ---
  const pabs = join(tmp, 'pabs')
  seedWorkspace(pabs)
  assertCase('10 product file absent → 0', 0, pabs)

  // --- R7 Package code names no Kit App by literal path: tests and comments included ---
  const r7 = join(tmp, 'r7')
  seedWorkspace(r7)
  put(
    r7,
    'packages/core/src/db.test.ts',
    "const sql = readFileSync(new URL('../../../apps/example-api/migrations/0001_init.sql', import.meta.url))\n",
  )
  assertCase('11a R7 App path in a Package test → 1', 1, r7, 'R7 packages/core/src/db.test.ts:1')
  put(
    r7,
    'config/kit/import-boundary-exemptions.txt',
    'packages/core/src/db.test.ts  # R7 takes no exemption\n',
  )
  assertCase('11b R7 ignores exemptions → 1', 1, r7, 'R7')
  const r7comment = join(tmp, 'r7comment')
  seedWorkspace(r7comment)
  put(r7comment, 'packages/core/src/fixture.test-support.ts', '/** see apps/mcp-example */\n')
  assertCase('11c R7 App path in a comment → 1', 1, r7comment, 'R7 .* → apps/mcp-example$')
  const r7spelled = join(tmp, 'r7spelled')
  seedWorkspace(r7spelled)
  put(
    r7spelled,
    'packages/core/src/manifest.test.ts',
    [
      "const doubled = 'apps//starter-api/package.json'",
      "const dotted = 'apps/./starter-api/package.json'",
      "const climbed = 'apps/fixture-api/../starter-api/package.json'",
      '',
    ].join('\n'),
  )
  put(r7spelled, 'packages/core/test/helper.cjs', "require('../../../apps/starter-api/x')\n")
  put(
    r7spelled,
    'packages/core/src/build/reader.test.ts',
    "const toml = new URL('../../../../apps/starter-api/wrangler.toml', import.meta.url)\n",
  )
  put(r7spelled, 'packages/core/build/fixture.ts', "export const app = '../../apps/starter-api'\n")
  put(
    r7spelled,
    'packages/core/src/checkout.test.ts',
    `const toml = new URL('file://${realpathSync(r7spelled)}/apps/starter-api/wrangler.toml')\n`,
  )
  for (const [name, marker] of [
    ['doubled slash', 'R7 packages/core/src/manifest.test.ts:1 → apps/starter-api$'],
    ['dot segment', 'R7 packages/core/src/manifest.test.ts:2 → apps/starter-api$'],
    ['parent segment', 'R7 packages/core/src/manifest.test.ts:3 → apps/starter-api$'],
    ['.cjs helper', 'R7 packages/core/test/helper.cjs:1 → apps/starter-api$'],
    ['nested build directory', 'R7 packages/core/src/build/reader.test.ts:1 → apps/starter-api$'],
    ['Package build directory', 'R7 packages/core/build/fixture.ts:1 → apps/starter-api$'],
    ['file URL into the checkout', 'R7 packages/core/src/checkout.test.ts:1 → apps/starter-api$'],
  ])
    assertCase(`11f R7 ${name} names the Kit App → 1`, 1, r7spelled, marker)
  const r7ok = join(tmp, 'r7ok')
  seedWorkspace(r7ok)
  put(
    r7ok,
    'packages/core/src/paths.test.ts',
    [
      "const synthetic = 'apps/fixture-api/wrangler.toml'",
      "const product = 'apps/acme-api/migrations'",
      "const longer = 'apps/example-api-fixture/x'",
      "const prefixed = 'myapps/example-api'",
      "const url = 'https://service.test/v1/apps/starter-api/jobs'",
      "const ipv6 = new URL('http://[::1]/apps/starter-api/jobs')",
      "const host = 'https://apps/starter-api'",
      "const local = new URL('./fixtures/apps/starter-api/seed.sql', import.meta.url)",
      '',
    ].join('\n'),
  )
  put(r7ok, 'packages/core/dist/index.js', "// built from '../../apps/example-api/x'\n")
  put(r7ok, 'packages/core/coverage/sorter.js', "// '../../apps/example-api/x'\n")
  assertCase('11d R7 synthetic, Product, network URL, local and ignored paths → 0', 0, r7ok)
  rmSync(join(r7ok, 'config/kit/zero-edit-zones.json'))
  assertCase('11e R7 without zones fails closed → 2', 2, r7ok, 'zero-edit-zones.json')

  // --- Every rule reads what Git tracks or would track, whatever the directory is named ---
  const forbidden = "import { api } from '@kit/example-api'\n"
  const nested = join(tmp, 'nested')
  seedWorkspace(nested)
  const planted = [
    ['R1', 'packages/core/src/build/r1.ts', forbidden],
    ['R2', 'packages/core/src/build/r2.ts', "import '../../../../apps/example-api/src/index'\n"],
    ['R3', 'apps/example-web/src/build/r3.ts', forbidden],
    ['R4', 'apps/example-web/src/build/r4.ts', "import { env } from 'cloudflare:workers'\n"],
    ['R5', 'apps/example-api/src/build/r5.ts', "import { LoginForm } from '@kit/auth/react'\n"],
    ['R6', 'packages/core/src/build/r6.ts', `${hostedImport}\n`],
  ]
  for (const [, file, source] of planted) put(nested, file, source)
  git(nested, 'add', '--', ...planted.map(([, file]) => file))
  for (const [rule, file] of planted)
    assertCase(
      `12a ${rule} tracked file in a nested build directory → 1`,
      1,
      nested,
      `^${rule} ${file}:1 → `,
    )
  put(nested, 'packages/core/src/build/untracked.ts', forbidden)
  assertCase(
    '12b untracked file that no ignore rule covers → 1',
    1,
    nested,
    '^R1 packages/core/src/build/untracked.ts:1 → ',
  )

  const named = join(tmp, 'named')
  seedWorkspace(named)
  const outputNames = ['dist', 'coverage', '.turbo', '.wrangler', 'node_modules']
  for (const name of outputNames) put(named, `packages/core/src/${name}/r1.ts`, forbidden)
  put(named, 'apps/example-web/dist/r4.ts', "import 'cloudflare:workers'\n")
  put(named, 'packages/core/src/dist/r7.ts', "export const app = '../../../../apps/starter-api'\n")
  git(named, 'add', '--force', '--', 'packages', 'apps')
  for (const name of outputNames)
    assertCase(
      `12c R1 tracked file in an ignored ${name} directory → 1`,
      1,
      named,
      `^R1 packages/core/src/${name}/r1.ts:1 → `,
    )
  assertCase(
    '12c R4 tracked file in an App dist → 1',
    1,
    named,
    '^R4 apps/example-web/dist/r4.ts:1 → ',
  )
  assertCase(
    '12c R7 tracked file in a nested dist → 1',
    1,
    named,
    '^R7 packages/core/src/dist/r7.ts:1 → ',
  )

  // --- Output Git ignores is not source, at any depth ---
  const output = join(tmp, 'output')
  seedWorkspace(output)
  put(output, 'apps/example-web/dist/assets/index.js', "import 'cloudflare:workers'\n")
  put(output, 'apps/example-api/src/fixtures/.wrangler/tmp/bundle.js', "import '@kit/auth/react'\n")
  put(output, 'packages/core/.turbo/cache.ts', forbidden)
  put(output, 'packages/core/node_modules/dep/index.js', forbidden)
  put(output, 'packages/core/src/coverage/report.js', forbidden)
  assertCase('12d ignored generated output → 0', 0, output)
  git(output, 'add', '--force', '--', 'apps/example-web/dist/assets/index.js')
  assertCase(
    '12e the same output once tracked → 1',
    1,
    output,
    '^R4 apps/example-web/dist/assets/index.js:1 → ',
  )

  // --- A listed directory link is walked, its tool output and dependencies left out ---
  const linked = join(tmp, 'linked')
  seedWorkspace(linked)
  put(linked, 'shared/build/bad.ts', forbidden)
  put(linked, 'shared/dist/out.js', forbidden)
  symlinkSync('../../../shared', join(linked, 'packages/core/src/linked'), 'dir')
  git(linked, 'add', '--', 'packages/core/src/linked')
  // Git lists a link named dist even where dist/ is ignored: a pointer to output, not source.
  symlinkSync('../../shared/dist', join(linked, 'apps/example-web/dist'), 'dir')
  assertCase(
    '12f directory link walked → 1',
    1,
    linked,
    '^R1 packages/core/src/linked/build/bad.ts:1',
  )
  assertCase(
    '12f output inside or behind a link left out',
    1,
    linked,
    'import-boundary: 1 violation',
  )

  // --- A linked worktree and a shallow clone check the same files as their origin ---
  const origin = join(tmp, 'origin')
  seedWorkspace(origin)
  git(origin, 'add', '--all')
  git(origin, ...identity, 'commit', '-qm', 'seed')
  put(origin, 'packages/core/src/build/r1.ts', forbidden)
  put(origin, 'apps/example-web/src/coverage/r4.ts', "import 'cloudflare:workers'\n")
  git(origin, 'add', '--force', '--all')
  git(origin, ...identity, 'commit', '-qm', 'plant')
  const worktree = join(tmp, 'origin-worktree')
  git(origin, 'worktree', 'add', '-q', '--detach', worktree)
  const shallow = join(tmp, 'origin-shallow')
  git(tmp, 'clone', '-q', '--depth', '1', `file://${origin}`, shallow)
  suite.test('12g linked worktree and shallow clone report what their origin reports → 1', () => {
    assert.equal(git(shallow, 'rev-parse', '--is-shallow-repository'), 'true')
    const report = (root: string) => {
      const { code, output } = scan(root)
      // The first line names the root.
      return { code, findings: output.split('\n').slice(1) }
    }
    const expected = report(origin)
    assert.equal(expected.code, 1, expected.findings.join('\n'))
    for (const marker of [
      'R1 packages/core/src/build/r1.ts:1 ',
      'R4 apps/example-web/src/coverage/r4.ts:1 ',
    ])
      assert.ok(
        expected.findings.some((line) => line.startsWith(marker)),
        `${marker}\n${expected.findings.join('\n')}`,
      )
    assert.deepEqual(report(worktree), expected)
    assert.deepEqual(report(shallow), expected)
  })
  // A staged removal is not pushed: the file HEAD holds is still checked.
  git(origin, 'rm', '-q', '--cached', '--', 'apps/example-web/src/coverage/r4.ts')
  assertCase(
    '12h ignored file whose removal is only staged → 1',
    1,
    origin,
    '^R4 apps/example-web/src/coverage/r4.ts:1 → ',
  )

  // --- No Git work tree, or a root below the top of one, fails closed ---
  const nogit = join(tmp, 'nogit')
  seedWorkspace(nogit)
  rmSync(join(nogit, '.git'), { recursive: true })
  assertCase('12i no Git work tree → 2', 2, nogit, 'git rev-parse --show-prefix failed')
  const enclosing = join(tmp, 'enclosing')
  seedWorkspace(enclosing)
  put(enclosing, '.gitignore', '/inner/\n')
  const inner = join(enclosing, 'inner')
  seedWorkspace(inner)
  rmSync(join(inner, '.git'), { recursive: true })
  put(inner, 'packages/core/src/bad.ts', forbidden)
  assertCase('12j root below the top of a work tree → 2', 2, inner, 'is not the top of its Git')

  // --- R8 example-api routes reach repos only through services ---
  const r8 = join(tmp, 'r8')
  seedWorkspace(r8)
  put(r8, 'apps/example-api/src/repos/journal.ts', 'export const list = () => []\n')
  put(r8, 'apps/example-api/src/routes/journal.ts', "import { list } from '../repos/journal'\n")
  assertCase(
    '13a R8 example-api route→repo → 1',
    1,
    r8,
    '^R8 apps/example-api/src/routes/journal.ts:1 → ',
  )
  const r8ok = join(tmp, 'r8ok')
  seedWorkspace(r8ok)
  put(r8ok, 'apps/example-api/src/repos/journal.ts', 'export const list = () => []\n')
  put(r8ok, 'apps/example-api/src/services/journal.ts', "export { list } from '../repos/journal'\n")
  put(
    r8ok,
    'apps/example-api/src/routes/journal.ts',
    "import { list } from '../services/journal'\n",
  )
  put(r8ok, 'apps/starter-api/package.json', '{ "name": "@kit/starter-api", "private": true }\n')
  put(r8ok, 'apps/starter-api/src/repos/journal.ts', 'export const list = () => []\n')
  put(r8ok, 'apps/starter-api/src/routes/journal.ts', "import { list } from '../repos/journal'\n")
  put(r8ok, 'apps/acme-api/package.json', '{ "name": "@acme/api", "private": true }\n')
  put(r8ok, 'apps/acme-api/src/repos/journal.ts', 'export const list = () => []\n')
  put(r8ok, 'apps/acme-api/src/routes/journal.ts', "import { list } from '../repos/journal'\n")
  assertCase('13b route→service, starter and Product route→repo allowed → 0', 0, r8ok)
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
await suite.finish()
