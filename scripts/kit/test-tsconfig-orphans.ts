import './lib/hermetic-git-preload'

import assert from 'node:assert/strict'
import { copyFileSync, existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { hermeticGitEnv } from './lib/hermetic-git'
import { chomp, createSuite, run, tempDir } from './lib/self-test'
import { testCompilerRecords } from './lib/tsconfig-records-selftest'

const scanner = join(import.meta.dir, 'check-tsconfig-orphans.ts')
const config = join(import.meta.dir, '../../config/kit/bunfig.gates.toml')
assert.ok(existsSync(scanner), `missing ${scanner}`)
const env = hermeticGitEnv()
const suite = createSuite('CP-TSCONFIG-ORPHAN self-test')

function assertCase(name: string, expected: number, tree: string, marker: string) {
  let evidence: string | undefined
  suite.test(name, () => {
    const { code, stdout } = run('bun', ['--no-env-file', `--config=${config}`, scanner], {
      env: { ...env, TSCONFIG_ORPHANS_ROOT: tree },
      mergeOutput: true,
    })
    const output = chomp(stdout)
    assert.equal(code, expected, output)
    evidence = output.split('\n').find((line) => line.includes(marker))
    assert.ok(evidence !== undefined, `expected output to contain '${marker}'\n${output}`)
  })
  if (evidence !== undefined) console.log(`    ${evidence}`)
}
function put(base: string, relativePath: string, contents: string) {
  const path = join(base, relativePath)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, contents)
}

function git(tree: string, ...args: string[]) {
  const { code, stderr } = run('git', args, { cwd: tree, env })
  assert.equal(code, 0, stderr)
}

function stage(tree: string) {
  git(tree, 'add', '-A')
}

function writeTsconfig(tree: string, include: string) {
  put(
    tree,
    'tsconfig.json',
    `{
  "compilerOptions": {
    "noEmit": true,
    "skipLibCheck": true,
    "module": "esnext",
    "moduleResolution": "bundler",
    "target": "esnext"
  },
  "include": [${include}]
}
`,
  )
}

// JSONC is deliberate: the gate must accept both the comment and trailing comma.
function writeProject(path: string, include: string) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(
    path,
    `{
  // Comments are legal in a tsconfig; the gate must still read this file.
  "compilerOptions": { "noEmit": true, "skipLibCheck": true },
  "include": [${include}],
}
`,
  )
}

// A shared base without explicit inputs is not a runnable project.
function writeBase(path: string) {
  writeFileSync(path, '{\n  "compilerOptions": { "noEmit": true, "strict": true }\n}\n')
}

function seedWorkspace(tree: string, workspace: string, typecheck: string) {
  const path = join(tree, workspace)
  const manifest = {
    name: `@kit/${basename(workspace)}`,
    private: true,
    ...(typecheck ? { scripts: { typecheck } } : {}),
  }
  put(path, 'package.json', `${JSON.stringify(manifest, null, 2)}\n`)
  writeProject(join(path, 'tsconfig.json'), '"src"')
  put(path, 'src/owned.ts', 'export const owned = 1\n')
}
// The gate reads git ls-files; only the throwaway tree's index is staged.
function seedTree(tree: string) {
  writeTsconfig(tree, '"scripts/kit/**/*.ts"')
  put(tree, 'scripts/kit/covered.ts', 'export const covered = 1\n')
  seedWorkspace(tree, 'packages/core', 'tsc --noEmit -p tsconfig.json')
  put(tree, 'packages/core/src/owned.ts', 'export const ownedByWorkspace = 1\n')
  git(tree, '-c', 'init.defaultBranch=main', 'init', '-q')
  stage(tree)
}

console.log('== CP-TSCONFIG-ORPHAN self-test ==')
const tmp = tempDir('cp-tsconfig-orphan-')
try {
  // --- clean tree → 0 (workspace src file is tracked, uncovered by the root
  //     project, and must NOT be reported: its workspace owns it) ---
  const clean = join(tmp, 'clean')
  seedTree(clean)
  assertCase('clean tree, workspace src not an orphan → 0', 0, clean, '0 orphan(s)')
  const linkedProject = join(tmp, 'linked-project')
  seedTree(linkedProject)
  const project = join(linkedProject, 'packages/core/tsconfig.json')
  copyFileSync(project, join(linkedProject, 'packages/core/project.json'))
  rmSync(project)
  symlinkSync('project.json', project)
  stage(linkedProject)
  assertCase('tracked tsconfig link owns its workspace → 0', 0, linkedProject, '0 orphan(s)')

  // --- a directory under packages/ with NO manifest is not a workspace: nothing
  //     runs a project for it, so its tracked TS must be reported (the hole the
  //     coverage subtraction used to open — Roxabi/roxabi-boilerplate-cf#245 made it reachable) ---
  const nomanifest = join(tmp, 'nomanifest')
  seedTree(nomanifest)
  put(nomanifest, 'packages/assets/src/stray.ts', 'export const stray = 1\n')
  stage(nomanifest)
  assertCase(
    'src under a manifest-less packages/ dir → 1',
    1,
    nomanifest,
    'ORPHAN packages/assets/src/stray.ts',
  )

  // --- same tree, covered from the root project → back to green ---
  writeTsconfig(nomanifest, '"scripts/kit/**/*.ts", "packages/assets/src/**/*.ts"')
  stage(nomanifest)
  assertCase('after covering it from the root project → 0', 0, nomanifest, '0 orphan(s)')

  // --- tracked tooling file outside every include glob → 1 ---
  const orphan = join(tmp, 'orphan')
  seedTree(orphan)
  put(orphan, 'tools/orphan.ts', 'export const orphan = 1\n')
  stage(orphan)
  assertCase('tracked orphan → 1 naming the path', 1, orphan, 'ORPHAN tools/orphan.ts')

  // --- same tree, include extended → back to green (the documented fix) ---
  writeTsconfig(orphan, '"scripts/kit/**/*.ts", "tools/**/*.ts"')
  stage(orphan)
  assertCase('after extending include → 0', 0, orphan, '0 orphan(s)')

  // Workspace tests outside src belong to a cited project, including imports.
  const workspaceTest = join(tmp, 'workspace-test')
  seedTree(workspaceTest)
  put(workspaceTest, 'packages/core/test/owned.test.ts', "import './helper'\n")
  put(workspaceTest, 'packages/core/test/helper.ts', 'export const helper = 1\n')
  writeProject(join(workspaceTest, 'packages/core/tsconfig.json'), '"src", "test/*.test.ts"')
  stage(workspaceTest)
  assertCase(
    'cited workspace project opens test and transitive helper → 0',
    0,
    workspaceTest,
    '0 orphan(s)',
  )

  seedWorkspace(workspaceTest, 'packages/core', 'tsc --noEmit')
  writeProject(join(workspaceTest, 'packages/core/tsconfig.json'), '"src", "test/*.test.ts"')
  stage(workspaceTest)
  assertCase('implicit workspace project owns test → 0', 0, workspaceTest, '0 orphan(s)')

  seedWorkspace(workspaceTest, 'packages/core', 'bun check --no-script')
  writeProject(join(workspaceTest, 'packages/core/tsconfig.json'), '"src", "test/*.test.ts"')
  stage(workspaceTest)
  assertCase('implicit bun check project owns test → 0', 0, workspaceTest, '0 orphan(s)')

  seedWorkspace(workspaceTest, 'packages/core', 'tsc --noEmit -p tsconfig.json')

  writeProject(join(workspaceTest, 'packages/core/tsconfig.json'), '"src"')
  stage(workspaceTest)
  assertCase(
    'test excluded from workspace project → 1',
    1,
    workspaceTest,
    'ORPHAN packages/core/test/owned.test.ts',
  )

  writeProject(join(workspaceTest, 'packages/core/tsconfig.test.json'), '"test/*.test.ts"')
  stage(workspaceTest)
  assertCase(
    'unused test project cannot own test → 1',
    1,
    workspaceTest,
    'ORPHAN packages/core/test/owned.test.ts',
  )

  seedWorkspace(
    workspaceTest,
    'packages/core',
    'tsc --noEmit -p tsconfig.json && tsc --noEmit -p tsconfig.test.json || true',
  )
  stage(workspaceTest)
  assertCase(
    'swallowed test project cannot own test → 1',
    1,
    workspaceTest,
    'ORPHAN packages/core/test/owned.test.ts',
  )

  // Textual citations are not sufficient proof that a checking command runs.
  const unsafeCoverage = join(tmp, 'unsafe-coverage')
  seedTree(unsafeCoverage)
  put(unsafeCoverage, 'packages/core/test/owned.test.ts', 'export const test = 1\n')
  for (const script of [
    'echo ok # tsc --noEmit -p tsconfig.json',
    'tsc --noEmit -p tsconfig.json; true',
    'true || tsc --noEmit -p tsconfig.json',
    'tsc --noEmit -p tsconfig.json --noCheck',
    'tsc --noEmit -p tsconfig.json --showConfig',
    'bun check --no-script -p tsconfig.json --noCheck',
    'bun check --no-script -p tsconfig.json --build',
    'bun check --no-script -p tsconfig.json src',
    'tsc --noEmit -p tsconfig.json & true',
    'echo $(tsc --noEmit -p tsconfig.json)',
  ]) {
    seedWorkspace(unsafeCoverage, 'packages/core', script)
    writeProject(join(unsafeCoverage, 'packages/core/tsconfig.json'), '"src", "test"')
    stage(unsafeCoverage)
    assertCase(
      `unsupported checking command: ${script} → orphan`,
      1,
      unsafeCoverage,
      'ORPHAN packages/core/test/owned.test.ts',
    )
  }

  // A newline after -p changes the shell command, despite looking like whitespace
  // to the legacy citation parser. The nested decoy avoids a PHANTOM diagnostic.
  const newlineCoverage = join(tmp, 'newline-coverage')
  seedTree(newlineCoverage)
  put(newlineCoverage, 'packages/core/test/owned.test.ts', 'export const test = 1\n')
  writeProject(join(newlineCoverage, 'packages/core/tsconfig.test.json'), '"test"')
  writeProject(join(newlineCoverage, 'packages/core/true/tsconfig.json'), '"../src"')
  put(
    newlineCoverage,
    'packages/core/package.json',
    String.raw`{"name":"@kit/core","private":true,"scripts":{"typecheck":"tsc --noEmit -p tsconfig.json && tsc --noEmit -p tsconfig.test.json && tsc --noEmit -p\ntrue"}}
`,
  )
  stage(newlineCoverage)
  assertCase(
    'newline command cannot own test → 1',
    1,
    newlineCoverage,
    'ORPHAN packages/core/test/owned.test.ts',
  )

  // noCheck inherited through extends is as unsafe as the command-line flag.
  seedWorkspace(unsafeCoverage, 'packages/core', 'tsc --noEmit -p tsconfig.json')
  put(
    unsafeCoverage,
    'packages/core/tsconfig.base.json',
    String.raw`{ "compilerOptions": { "noCheck": true } }
`,
  )
  put(
    unsafeCoverage,
    'packages/core/tsconfig.json',
    String.raw`{ "extends": "./tsconfig.base.json", "include": ["src", "test"] }
`,
  )
  stage(unsafeCoverage)
  assertCase(
    'inherited noCheck cannot own test → 1',
    1,
    unsafeCoverage,
    'ORPHAN packages/core/test/owned.test.ts',
  )

  // Imports outside the workspace still need root-program ownership.
  const outsideWorkspace = join(tmp, 'outside-workspace')
  seedTree(outsideWorkspace)
  put(outsideWorkspace, 'packages/core/test/owned.test.ts', "import '../../../tools/helper'\n")
  put(outsideWorkspace, 'tools/helper.ts', 'export const helper = 1\n')
  writeProject(join(outsideWorkspace, 'packages/core/tsconfig.json'), '"src", "test"')
  stage(outsideWorkspace)
  assertCase(
    'workspace import cannot own external tooling → 1',
    1,
    outsideWorkspace,
    'ORPHAN tools/helper.ts',
  )

  // A syntactically valid but invalid compiler configuration cannot own tests.
  const badTest = join(tmp, 'bad-test')
  seedTree(badTest)
  put(badTest, 'packages/core/test/bad.test.ts', 'export const test = 1\n')
  put(
    badTest,
    'packages/core/tsconfig.json',
    String.raw`{ "compilerOptions": { "target": "not-a-target" }, "include": ["src", "test"] }
`,
  )
  stage(badTest)
  assertCase(
    'invalid workspace configuration cannot own test → 1',
    1,
    badTest,
    'ORPHAN packages/core/test/bad.test.ts',
  )

  // A base with no explicit inputs cannot claim files by tsc's default sweep.
  const baseTest = join(tmp, 'base-test')
  seedTree(baseTest)
  put(baseTest, 'packages/core/test/stray.test.ts', 'export const test = 1\n')
  writeBase(join(baseTest, 'packages/core/tsconfig.base.json'))
  seedWorkspace(
    baseTest,
    'packages/core',
    'tsc --noEmit -p tsconfig.json && tsc --noEmit -p tsconfig.base.json',
  )
  stage(baseTest)
  assertCase(
    'cited base cannot own test by default sweep → 1',
    1,
    baseTest,
    'ORPHAN packages/core/test/stray.test.ts',
  )

  // --- .tsx / .mts / .cts are in scope too ---
  const exts = join(tmp, 'exts')
  seedTree(exts)
  put(exts, 'tools/widget.tsx', 'export const a = 1\n')
  put(exts, 'tools/loader.mts', 'export const b = 1\n')
  put(exts, 'tools/legacy.cts', 'exports.c = 1\n')
  stage(exts)
  assertCase('tsx + mts + cts orphans → 1', 1, exts, '3 orphan file(s)')

  // --- untracked file is out of scope (git ls-files is the source of truth) ---
  const untracked = join(tmp, 'untracked')
  seedTree(untracked)
  put(untracked, 'tools/scratch.ts', 'export const scratch = 1\n')
  assertCase('untracked orphan ignored → 0', 0, untracked, '0 orphan(s)')

  // A staged removal is not pushed: the orphan HEAD holds must still fail
  // (go-silex/unkillable-kit#394; same listing rule as go-silex/unkillable-kit#392).
  const stagedRemoval = join(tmp, 'staged-removal')
  seedTree(stagedRemoval)
  put(stagedRemoval, 'tools/orphan.ts', 'export const orphan = 1\n')
  stage(stagedRemoval)
  git(stagedRemoval, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'plant orphan')
  assertCase('committed orphan → 1', 1, stagedRemoval, 'ORPHAN tools/orphan.ts')
  git(stagedRemoval, 'rm', '-q', '--cached', '--', 'tools/orphan.ts')
  assertCase('orphan whose removal is only staged → 1', 1, stagedRemoval, 'ORPHAN tools/orphan.ts')

  // An uncommitted `git mv` or `git rm` leaves HEAD's path off disk: no project can open it,
  // so it is neither an orphan nor a manifest to read.
  const offDisk = join(tmp, 'off-disk')
  seedTree(offDisk)
  git(offDisk, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'seed')
  git(offDisk, 'mv', 'scripts/kit/covered.ts', 'scripts/kit/renamed.ts')
  assertCase('covered file renamed by an uncommitted git mv → 0', 0, offDisk, '0 orphan(s)')
  git(offDisk, 'rm', '-rq', '--', 'packages/core')
  assertCase('workspace removed by an uncommitted git rm → 0', 0, offDisk, '0 orphan(s)')

  // A directory that replaces a former tracked manifest must not be opened (EISDIR).
  // Skipping it drops the workspace, so its src becomes an orphan — exit 1, not a crash.
  const dirReplace = join(tmp, 'dir-replace')
  seedTree(dirReplace)
  put(
    dirReplace,
    'apps/web/package.json',
    '{ "name": "web", "scripts": { "typecheck": "tsc -p tsconfig.json" } }\n',
  )
  writeProject(join(dirReplace, 'apps/web/tsconfig.json'), '"src/**/*.ts"')
  put(dirReplace, 'apps/web/src/index.ts', 'export const web = 1\n')
  stage(dirReplace)
  git(dirReplace, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'workspace')
  git(dirReplace, 'rm', '-q', '--', 'apps/web/package.json')
  mkdirSync(join(dirReplace, 'apps/web/package.json'), { recursive: true })
  writeFileSync(join(dirReplace, 'apps/web/package.json/nested.txt'), 'not a manifest\n')
  assertCase(
    'workspace manifest replaced by a directory → 1 (no EISDIR)',
    1,
    dirReplace,
    'ORPHAN apps/web/src/index.ts',
  )

  // --- fail-closed: no git checkout → 2 ---
  const nogit = join(tmp, 'nogit')
  mkdirSync(join(nogit, 'scripts/kit'), { recursive: true })
  copyFileSync(join(clean, 'tsconfig.json'), join(nogit, 'tsconfig.json'))
  put(nogit, 'scripts/kit/covered.ts', 'export const covered = 1\n')
  assertCase('no git checkout → 2', 2, nogit, 'git ls-files failed')

  // --- fail-closed: unloadable root project → 2 ---
  const badconf = join(tmp, 'badconf')
  seedTree(badconf)
  put(badconf, 'tsconfig.json', '{ "include": [\n')
  assertCase('unloadable root project → 2', 2, badconf, 'tsc failed for tsconfig.json')

  console.log()
  console.log('-- citation: every runnable workspace project is run by its own script --')

  // --- both workspace programs cited by `typecheck` → 0 (the shape of
  //     apps/example-web: browser project + Node test project) ---
  const cited = join(tmp, 'cited')
  seedTree(cited)
  seedWorkspace(
    cited,
    'apps/web',
    'tsc --noEmit -p tsconfig.json && tsc --noEmit -p tsconfig.test.json',
  )
  writeProject(join(cited, 'apps/web/tsconfig.test.json'), '"src/**/*.test.ts"')
  stage(cited)
  assertCase('both workspace projects cited → 0', 0, cited, 'project(s) all cited')

  // --- the attack: drop the second half of the `typecheck` script → 1 ---
  const uncited = join(tmp, 'uncited')
  seedTree(uncited)
  seedWorkspace(uncited, 'apps/web', 'tsc --noEmit -p tsconfig.json')
  writeProject(join(uncited, 'apps/web/tsconfig.test.json'), '"src/**/*.test.ts"')
  stage(uncited)
  assertCase(
    'test project dropped from typecheck → 1 naming it',
    1,
    uncited,
    'UNCITED apps/web/tsconfig.test.json',
  )

  // --- same tree, citation restored → back to green (the documented fix) ---
  seedWorkspace(
    uncited,
    'apps/web',
    'tsc --noEmit -p tsconfig.json && tsc --noEmit -p tsconfig.test.json',
  )
  stage(uncited)
  assertCase('after restoring the citation → 0', 0, uncited, 'project(s) all cited')

  // Bun commands cite projects with either project flag syntax and a direct path.
  // Put the test outside src/ to prove the second command adds coverage too.
  const bunCited = join(tmp, 'bun-cited')
  seedTree(bunCited)
  seedWorkspace(
    bunCited,
    'apps/web',
    'bun check --no-pretty -p tsconfig.json --no-script && /fake/bin/bun check --no-script --project=tsconfig.test.json',
  )
  put(bunCited, 'apps/web/test/owned.test.ts', 'export const owned = 1\n')
  writeProject(join(bunCited, 'apps/web/tsconfig.test.json'), '"test"')
  stage(bunCited)
  assertCase('both bun check projects cited and eligible → 0', 0, bunCited, 'project(s) all cited')

  seedWorkspace(bunCited, 'apps/web', 'bun check --no-script --project tsconfig.json')
  stage(bunCited)
  assertCase(
    'test project dropped from bun check → 1 naming it',
    1,
    bunCited,
    'UNCITED apps/web/tsconfig.test.json',
  )

  // Multiple Bun project flags invalidate the chain, even though Bun itself
  // checks the last project. A src/ witness exercises citation, not coverage.
  const bunLastProject = join(tmp, 'bun-last-project')
  seedTree(bunLastProject)
  seedWorkspace(
    bunLastProject,
    'apps/web',
    'bun check --no-script -p tsconfig.json -p tsconfig.test.json',
  )
  put(bunLastProject, 'apps/web/src/owned.ts', 'export const broken: number = "not a number"\n')
  writeProject(join(bunLastProject, 'apps/web/tsconfig.test.json'), '"src/**/*.test.ts"')
  put(bunLastProject, 'apps/web/src/owned.test.ts', 'export const test = 1\n')
  stage(bunLastProject)
  assertCase(
    'multiple Bun project flags invalidate citation → 1 naming the first project',
    1,
    bunLastProject,
    'UNCITED apps/web/tsconfig.json',
  )

  // Product-generated setup can precede an eligible checker.
  const productChain = join(tmp, 'product-chain')
  seedTree(productChain)
  seedWorkspace(
    productChain,
    'apps/web',
    'mkdir -p ../../.wrangler && wrangler types ../../.wrangler/product-worker-configuration.d.ts --include-env=false && bun check --no-script --no-pretty -p tsconfig.json',
  )
  put(productChain, 'apps/web/test/owned.test.ts', 'export const test = 1\n')
  writeProject(join(productChain, 'apps/web/tsconfig.json'), '"src", "test"')
  stage(productChain)
  assertCase('Product-generated checker chain cites and covers → 0', 0, productChain, '0 orphan(s)')

  // An actual `check` script makes the risk concrete; refusal must not depend on
  // whether that script exists today or on workspace tests needing coverage.
  const scripted = join(tmp, 'scripted')
  seedTree(scripted)
  seedWorkspace(scripted, 'apps/web', 'bun check -p tsconfig.json')
  put(
    scripted,
    'apps/web/package.json',
    String.raw`{"name":"@kit/web","private":true,"scripts":{"check":"true","typecheck":"bun check -p tsconfig.json"}}
`,
  )
  stage(scripted)
  assertCase(
    'workspace bun check without --no-script → 1',
    1,
    scripted,
    'SCRIPTED apps/web — "bun check" without --no-script',
  )

  for (const script of [
    'bun check -p tsconfig.json # --no-script',
    'bun check -p tsconfig.json -- --no-script',
  ]) {
    seedWorkspace(scripted, 'apps/web', script)
    stage(scripted)
    assertCase(
      `bun check needs --no-script as a flag: ${script} → 1`,
      1,
      scripted,
      'SCRIPTED apps/web — "bun check" without --no-script',
    )
  }

  seedWorkspace(scripted, 'apps/web', 'bun check --no-script -p tsconfig.json')
  put(
    scripted,
    'package.json',
    String.raw`{"name":"fixture","private":true,"scripts":{"typecheck:tooling":"bun check -p tsconfig.json"}}
`,
  )
  stage(scripted)
  assertCase(
    'root bun check without --no-script → 1',
    1,
    scripted,
    'SCRIPTED root — "bun check" without --no-script',
  )

  // --- a project present but not yet staged is audited too: it is already the
  //     program vite/vitest/tsserver load ---
  const unstaged = join(tmp, 'unstaged')
  seedTree(unstaged)
  seedWorkspace(unstaged, 'apps/web', 'tsc --noEmit -p tsconfig.json')
  stage(unstaged)
  writeProject(join(unstaged, 'apps/web/tsconfig.test.json'), '"src/**/*.test.ts"')
  assertCase(
    'untracked-but-present project audited → 1',
    1,
    unstaged,
    'UNCITED apps/web/tsconfig.test.json',
  )

  // --- bare `tsc --noEmit` runs <cwd>/tsconfig.json: a citation, not a hole ---
  const implicit = join(tmp, 'implicit')
  seedTree(implicit)
  seedWorkspace(implicit, 'apps/web', 'tsc --noEmit')
  stage(implicit)
  assertCase('implicit cwd project counted as cited → 0', 0, implicit, 'project(s) all cited')

  // --- no `typecheck` script at all → 1 (nothing runs the project) ---
  const noscript = join(tmp, 'noscript')
  seedTree(noscript)
  seedWorkspace(noscript, 'apps/web', '')
  stage(noscript)
  assertCase(
    'workspace without typecheck script → 1',
    1,
    noscript,
    'apps/web has no "typecheck" script',
  )

  // --- a base declaring no inputs is not runnable → not demanded (the rule is
  //     structural: the same file gains an `include` below and is demanded) ---
  const base = join(tmp, 'base')
  seedTree(base)
  seedWorkspace(base, 'packages/cfg', 'tsc --noEmit -p tsconfig.json')
  writeBase(join(base, 'packages/cfg/tsconfig.shared.json'))
  stage(base)
  assertCase('base without files/include/references ignored → 0', 0, base, 'project(s) all cited')

  writeProject(join(base, 'packages/cfg/tsconfig.shared.json'), '"src"')
  stage(base)
  assertCase(
    'same file once it declares inputs → 1',
    1,
    base,
    'UNCITED packages/cfg/tsconfig.shared.json',
  )

  // --- script citing a project that does not exist → 1 ---
  const phantom = join(tmp, 'phantom')
  seedTree(phantom)
  seedWorkspace(
    phantom,
    'apps/web',
    'tsc --noEmit -p tsconfig.json && tsc --noEmit -p tsconfig.test.json',
  )
  stage(phantom)
  assertCase(
    'typecheck citing a missing project → 1',
    1,
    phantom,
    'PHANTOM apps/web/tsconfig.test.json',
  )

  // --- fail-closed: an unreadable workspace tsconfig must not read as "this
  //     workspace has no project" (that would be silently green) → 2 ---
  const badws = join(tmp, 'badws')
  seedTree(badws)
  seedWorkspace(badws, 'apps/web', 'tsc --noEmit -p tsconfig.json')
  put(badws, 'apps/web/tsconfig.json', '{ "compilerOptions": { ')
  stage(badws)
  assertCase('unparseable workspace tsconfig → 2', 2, badws, 'cannot parse apps/web/tsconfig.json')

  // --- the complete case: workspace src/ with no project at all. Coverage
  //     subtracts src/, citation used to audit 0 projects and print OK. ---
  const ghost = join(tmp, 'ghost')
  seedTree(ghost)
  put(ghost, 'packages/ghost/package.json', '{\n  "name": "@kit/ghost",\n  "private": true\n}\n')
  put(ghost, 'packages/ghost/src/index.ts', 'export const broken: number = "not a number"\n')
  stage(ghost)
  assertCase('workspace src without a project → 1', 1, ghost, 'NO PROJECT packages/ghost')

  // --- `echo … -p` names the project without running tsc ---
  const echo = join(tmp, 'echo')
  seedTree(echo)
  seedWorkspace(echo, 'apps/web', 'echo skipping -p tsconfig.json')
  stage(echo)
  assertCase('echo naming -p is not a citation → 1', 1, echo, 'UNCITED apps/web/tsconfig.json')

  // These checkers never run. A tracked source error would escape a green gate.
  const unreached = join(tmp, 'unreached')
  seedTree(unreached)
  for (const script of [
    'echo done # && bun check --no-script -p tsconfig.json',
    'true || bun check --no-script -p tsconfig.json',
    'bun check --no-script --no-pretty -p tsconfig.json; echo done',
    "echo '&& bun check --no-script -p tsconfig.json &&'",
    'bun check --no-script --no-pretty -p tsconfig.json good.ts',
    'bun check --no-script --no-pretty -p tsconfig.json --noCheck',
    'bun check --no-script -p tsconfig.json # trailing comment',
    'true || tsc --noEmit -p tsconfig.json',
  ]) {
    seedWorkspace(unreached, 'apps/web', script)
    put(unreached, 'apps/web/src/owned.ts', 'export const broken: number = "not a number"\n')
    put(unreached, 'apps/web/good.ts', 'export const good = 1\n')
    writeTsconfig(unreached, '"scripts/kit/**/*.ts", "apps/web/good.ts"')
    stage(unreached)
    assertCase(
      `checker does not cite a project: ${script} → 1`,
      1,
      unreached,
      'UNCITED apps/web/tsconfig.json',
    )
  }

  seedWorkspace(unreached, 'apps/web', "echo '#' && tsc --noEmit -p tsconfig.json")
  stage(unreached)
  assertCase(
    'quoted hash does not comment out a legacy checker → 0',
    0,
    unreached,
    'project(s) all cited',
  )

  // A comment ends at its line: the legacy checker on the next line still runs and is cited.
  seedWorkspace(unreached, 'apps/web', 'echo ready # setup finished\ntsc --noEmit -p tsconfig.json')
  stage(unreached)
  assertCase(
    "comment does not hide the next line's legacy checker → 0",
    0,
    unreached,
    'project(s) all cited',
  )

  // --- `|| true` runs tsc but the script cannot fail ---
  const swallow = join(tmp, 'swallow')
  seedTree(swallow)
  seedWorkspace(swallow, 'apps/web', 'tsc --noEmit -p tsconfig.json || true')
  stage(swallow)
  assertCase('typecheck || true swallows tsc status → 1', 1, swallow, 'SWALLOWED apps/web')

  // --- a pipe: tsc's status is the last command's, not tsc's ---
  const pipe = join(tmp, 'pipe')
  seedTree(pipe)
  seedWorkspace(pipe, 'apps/web', 'tsc --noEmit -p tsconfig.json | tail -1')
  stage(pipe)
  assertCase('typecheck piped swallows tsc status → 1', 1, pipe, 'SWALLOWED apps/web')
  testCompilerRecords({ tmp, seedTree, put, stage, assertCase, suite, env, scanner, config })
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
suite.finish()
