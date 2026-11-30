import { parsePackageManifest } from './jsonc-strict'

const gate = 'bun --no-env-file --config=config/kit/bunfig.gates.toml'
const preloadPath = './scripts/kit/lib/hermetic-git-preload.ts'

// Some live tools historically have test-shaped filenames. These are not fixture suites.
const liveRunners: Readonly<Record<string, string>> = {
  'scripts/kit/test-coverage.ts': 'changed-base coverage uses the caller Git view',
}

// Existing noncanonical commands are pinned by alias AND full text, never by alias alone.
const existingCommands: Readonly<Record<string, string>> = {
  // TypeScript diagnostics use Bun's built-in checker, not a file launcher.
  'typecheck:tooling': 'bun check --no-script --no-pretty -p tsconfig.json',
  // These forward named tasks to application workspaces rather than Kit self-tests.
  'test:e2e:design-system': 'bun run --filter @kit/example-web test:e2e:design-system',
  'db:migrate': 'bun run --filter @kit/example-api db:migrate',
  'db:seed': 'bun run --filter @kit/example-api db:seed',
  'db:seed:reset': 'bun run --filter @kit/example-api db:seed:reset',
  'db:reset': 'bun run --filter @kit/example-api db:reset',
  'smoke:mcp': 'bun run --filter @kit/mcp-example smoke:stdio',
  'i18n:check':
    'bun run --filter @kit/example-web test -- src/messages/messages.contract.test.ts && bun run --filter @kit/example-api test -- src/messages/messages.contract.test.ts',
  // These live maintainer commands intentionally use the default Bun configuration.
  'changelog:media': 'bun --no-env-file scripts/kit/changelog-media.ts',
  'release:prepare': 'bun --no-env-file scripts/kit/release-prepare.ts',
  // Inherited overrides must not alter the production gates' policy.
  'extract-dry-run': `env -u EXTRACT_ROOT ${gate} --no-install scripts/kit/extract-dry-run.ts`,
  'quality-gates:check': `env -u QG_FILE_EXEMPTIONS -u QG_FILE_MAX -u QG_FILE_ROOTS -u QG_FILE_PRODUCT_EXEMPTIONS QG_FILE_MODE=tree ${gate} run scripts/kit/check_file_length.ts && env -u QG_FOLDER_EXEMPTIONS -u QG_FOLDER_MAX -u QG_FOLDER_ROOTS -u QG_FOLDER_PRODUCT_EXEMPTIONS ${gate} run scripts/kit/check_folder_size.ts`,
  'wrangler-migrations:check': `env -u WRANGLER_MIG_ROOT ${gate} run scripts/kit/check-wrangler-migrations-dir.ts`,
  // These live commands use redirection and conditional shell control flow.
  prepare: 'git config --get core.hooksPath >/dev/null 2>&1 || lefthook install',
  // Vitest clears its module cache only when bun.lock changes, not when the install does
  // (go-silex/unkillable-kit#377).
  postinstall: 'rm -rf node_modules/.vitest-cache',
  'deploy-gate:check': `SOURCE_BRANCH=main ${gate} scripts/kit/promote-deploy.ts --check && if git rev-parse -q --verify refs/remotes/origin/deploy/staging >/dev/null; then SOURCE_BRANCH=staging ${gate} scripts/kit/promote-deploy.ts --check; fi`,
}

const staticCommand =
  /^(?:bash scripts\/kit\/(?:[\w-]+\/)*[\w-]+\.sh(?: --[\w-]+)*|turbo (?:dev|build|typecheck|test|run build(?: --filter=@kit\/[\w-]+)+)|biome check (?:--error-on-warnings|--write) \.|knip --config knip\.ts)$/
const packageAlias = /^bun run (\w[\w:-]*)$/
const canonicalPath = /^scripts\/kit\/(?:\w[\w.-]*\/)*\w[\w.-]*\.ts$/
const staticArgument = /^[\w@.:/=+,-]+$/

function gateLaunchIssue(command: string): string | undefined {
  const words = command.slice(gate.length + 1).split(' ')
  let index = 0
  if (words[index] === '--no-install') index++
  // Bun 1.4.5 accepts the two-token preload option after `run`, not before it.
  if (words[index] === 'run') index++
  const preloaded = words[index] === '--preload' && words[index + 1] === preloadPath
  if (preloaded) index += 2
  const path = words[index]
  if (
    !(
      path &&
      canonicalPath.test(path) &&
      words.slice(index + 1).every((arg) => staticArgument.test(arg))
    )
  ) {
    return `noncanonical Bun launch: ${command}`
  }
  const liveReason = liveRunners[path]
  if (liveReason)
    return preloaded ? `${path} must not preload hermetic Git: ${liveReason}` : undefined
  const name = path.slice(path.lastIndexOf('/') + 1)
  const selfTest = /^(?:test-.+|.+\.test)\.ts$/.test(name)
  if (selfTest && !preloaded) return `${path} must launch with --preload ${preloadPath}`
  if (!selfTest && preloaded)
    return `${path} is not a Kit TypeScript self-test and must not preload hermetic Git`
}

export function readPackageScripts(text: string): Readonly<Record<string, string>> {
  const manifest = parsePackageManifest(text) as { scripts?: unknown } | null
  const scripts = manifest?.scripts
  if (
    scripts === null ||
    typeof scripts !== 'object' ||
    Array.isArray(scripts) ||
    Object.values(scripts).some((command) => typeof command !== 'string')
  ) {
    throw new Error('package.json: scripts must be an object of command strings')
  }
  return scripts as Readonly<Record<string, string>>
}

export function packageScriptIssue(
  name: string,
  scripts: Readonly<Record<string, string>>,
): string | undefined {
  const command = scripts[name]
  if (!command) return 'empty command'
  if (existingCommands[name] === command) return undefined
  if (/\$\(|`|[\r\n]|\b(?:cd|eval)\s/.test(command)) return `dynamic shell syntax: ${command}`
  for (const clause of command.split(/&&|\|\||[;|]/)) {
    const part = clause.trim()
    if (staticCommand.test(part)) continue
    const target = packageAlias.exec(part)?.[1]
    if (target && Object.hasOwn(scripts, target)) continue
    if (!part.startsWith(`${gate} `)) return `unsupported package command: ${part}`
    const issue = gateLaunchIssue(part)
    if (issue) return issue
  }
}
