// Loaded before the clone has dependencies: import only modules that need none.
// Product identity sources. Supplied files are proven in a disposable clone before any Product write.
import {
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { ProductSkin } from '../product-identity'
import { applySkinChange, planSkinChange } from '../skin/skin-sync'
import { die, type IdentityOptions, type WebStarter } from './create-product-args'
import { identityDestinations, identityDirectory } from './create-product-destinations'
import { CommandFailure, gateFlags, type ProductCommands } from './create-product-process'

type Target = { name: string; webStarter?: WebStarter }

// After the staged checks, reject mistyped adapters and orphaned Skin sources before linting
// the whole checkout. All five checks still run before accepting the identity.
const sourceGates = ['typecheck:tooling', 'tsconfig-orphans:check', 'lint', 'doc:check', 'knip']

const destinations = ({ name, webStarter }: Target, { skin }: IdentityOptions) =>
  identityDestinations(name, webStarter, skin !== undefined)

function buildSource({ name, webStarter }: Target, output: string | undefined, skin: boolean) {
  const assets = webStarter === 'web-shell' ? `, assets: 'apps/${name}-web/public'` : ''
  const outputs = output ? `{ file: '${output}'${assets} }` : ''
  return `// Run after editing this directory; \`--check\` only compares. To use the identity in another
// surface, add its output. See docs/kit/playbooks/design-document.md#product-identity
import { runProductIdentity } from '../../../scripts/kit/product-identity'
${skin ? "import * as skin from './skin-adapter'\n" : ''}
runProductIdentity({
  directory: import.meta.dir,${skin ? '\n  skin,' : ''}
  // Values DESIGN.md cannot express: shadows, density, asset paths and contexts.
  overrides: {},
  outputs: [${outputs}],
  check: process.argv.includes('--check'),
})
`
}

/** Without a supplied Document, the Product still starts with one it can edit. */
function neutralDocument(name: string): string {
  return `---
version: alpha
name: ${JSON.stringify(name)}
---

# Visual identity

Add colors, typography, spacing and corner radius to the block above. Anything left out keeps the
Kit's neutral value. See [Build from DESIGN.md](../../../docs/kit/playbooks/design-document.md).
`
}

export function writeIdentitySources(root: string, target: Target, options: IdentityOptions) {
  const paths = destinations(target, options)
  mkdirSync(join(root, identityDirectory), { recursive: true })
  const document = join(root, paths.document)
  if (options.design === undefined) writeFileSync(document, neutralDocument(target.name))
  else copyFileSync(options.design, document)
  if (options.skin && paths.adapter) copyFileSync(options.skin.adapter, join(root, paths.adapter))
  const build = buildSource(target, paths.output, options.skin !== undefined)
  writeFileSync(join(root, paths.build), build)
}

async function installSkin(root: string, source: string) {
  const directory = join(root, identityDirectory)
  // The operator selects this module on the command line.
  const module = await import(pathToFileURL(join(directory, 'skin-adapter.ts')).href)
  const { adapter, catalog = { components: {}, templates: {} } } = module as Partial<ProductSkin>
  if (typeof adapter !== 'function')
    throw new Error('--skin-adapter must export an `adapter` function')
  const change = {
    manifestPath: join(directory, 'skin.json'),
    target: { source: resolve(source) },
    adapter,
    catalog,
  }
  applySkinChange({ ...change, plan: planSkinChange(change).id })
}

function requireSources({ design, skin }: IdentityOptions) {
  const isFile = (path: string) => statSync(path, { throwIfNoEntry: false })?.isFile()
  if (design !== undefined && !isFile(design)) die(`--design is not a file: ${design}`)
  if (!skin) return
  if (!statSync(skin.source, { throwIfNoEntry: false })?.isDirectory())
    die(`--skin is not a directory: ${skin.source}`)
  if (!isFile(skin.adapter)) die(`--skin-adapter is not a file: ${skin.adapter}`)
}

function refuseLeftOut(output: string, separator: string) {
  const files = output.split(separator).filter(Boolean)
  if (files.length > 0)
    die(
      `visual identity refused: Git would leave these files out of the commit: ${files.join(', ')}; rename them or change the exclusion; the clone is unchanged`,
    )
}

/** Ask the clone's own Git about every fixed identity path, before any of them exists. */
async function requirePlannedPaths(commands: ProductCommands, paths: string[]) {
  const args = ['check-ignore', '--', ...paths]
  const { code, bytes } = await commands.run('git', args, { capture: true })
  // 1 means that no path is ignored.
  if (code !== 0 && code !== 1) throw new CommandFailure(code)
  refuseLeftOut(bytes.toString(), '\n')
}

/**
 * Refuse any staged-copy file that the Product commit would leave out. `git add` skips ignored files
 * without failing, and the clone can hold exclusions of its own that the copy does not have.
 */
async function requireCommittable(commands: ProductCommands, copy: string, paths: string[]) {
  const others = ['ls-files', '--others', '-z']
  const clone = [`--git-dir=${await commands.text('git', ['rev-parse', '--absolute-git-dir'])}`]
  const queries = [
    [...others, '--', ...paths],
    [...clone, `--work-tree=${copy}`, ...others, '--ignored', '--exclude-standard', '--', ...paths],
  ]
  for (const query of queries) refuseLeftOut(await commands.text('git', query, { cwd: copy }), '\0')
}

/**
 * Check the fixed paths of every identity, then prove supplied files, if any, and return the directory holding the accepted sources; the caller
 * releases it. The dedicated clone has no dependencies yet, so they are installed in a copy.
 */
export async function stageIdentity(
  commands: ProductCommands,
  target: Target,
  options: IdentityOptions,
  parentSha: string,
): Promise<string | undefined> {
  requireSources(options)
  const planned = destinations(target, options)
  await requirePlannedPaths(commands, Object.values(planned))
  if (options.design === undefined && !options.skin) return
  const scratch = mkdtempSync(join(tmpdir(), 'create-product-identity-'))
  try {
    const root = join(scratch, 'clone')
    const clone = ['clone', '-q', '--shared', '--no-checkout', '--', process.cwd(), root]
    await commands.checked('git', clone)
    const inClone = { cwd: root }
    await commands.checked('git', ['checkout', '-q', '--detach', parentSha], inClone)
    const install = ['install', '--frozen-lockfile', '--ignore-scripts']
    await commands.checked('bun', install, inClone)
    writeIdentitySources(root, target, options)
    if (options.skin) {
      try {
        await installSkin(root, options.skin.source)
      } catch (error) {
        die(`visual identity refused: ${error instanceof Error ? error.message : error}`)
      }
    }
    async function prove(args: string[], reason: string) {
      const { code } = await commands.run('bun', args, inClone)
      if (code !== 0) die(`visual identity refused: ${reason}; the clone is unchanged`)
    }
    const format = ['x', '--no-install', 'biome', 'check', '--write', '--files-ignore-unknown=true']
    await prove([...format, '--', identityDirectory], 'its files do not pass Biome')
    await prove([...gateFlags, planned.build], 'the design input is invalid')
    // The later commit hook would refuse these files after the remote rewrite: run it on them now.
    // With the parent as its base, it reads only what is staged here, not the inherited history.
    const base = ['update-ref', 'refs/remotes/origin/main', parentSha]
    await commands.checked('git', base, inClone)
    const app = `apps/${target.name}-web`
    // The hook reads the outputs against their App's dependencies.
    if (target.webStarter)
      copyFileSync(
        join(root, `apps/starter-${target.webStarter}/package.json`),
        join(root, app, 'package.json'),
      )
    const staged = target.webStarter ? [identityDirectory, app] : [identityDirectory]
    await commands.checked('git', ['add', '--', ...staged], inClone)
    await requireCommittable(commands, root, staged)
    const hook = [...gateFlags, 'scripts/kit/lefthook-pre-commit.ts']
    await prove(hook, 'the pre-commit checks do not pass with these files')
    // The outputs belong to an App this copy does not have.
    if (target.webStarter) {
      const drop = ['rm', '-rqf', '--', app]
      await commands.checked('git', drop, inClone)
    }
    for (const gate of sourceGates) await prove(['run', gate], `${gate} fails with these files`)
    cpSync(join(root, identityDirectory), join(scratch, 'accepted'), { recursive: true })
    rmSync(root, { recursive: true, force: true })
    return scratch
  } catch (error) {
    rmSync(scratch, { recursive: true, force: true })
    throw error
  }
}

export function adoptIdentity(staged: string | undefined, target: Target) {
  if (staged) cpSync(join(staged, 'accepted'), identityDirectory, { recursive: true })
  else writeIdentitySources('.', target, {})
}

export function releaseIdentity(staged: string | undefined) {
  if (staged) rmSync(staged, { recursive: true, force: true })
}
