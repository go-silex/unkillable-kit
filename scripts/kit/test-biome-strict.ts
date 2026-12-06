import assert from 'node:assert/strict'
import { copyFileSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createSuite, run, tempDir } from './lib/self-test'

// CP-BIOME: the pre-commit invocation does not pass --error-on-warnings.
const kitRoot = resolve(import.meta.dir, '../..')
const config = join(kitRoot, 'biome.json')
const biome = join(kitRoot, 'node_modules/@biomejs/biome/bin/biome')
assert.ok(statSync(config).isFile(), `missing ${config}`)
assert.ok(!process.env.BIOME_BINARY, 'BIOME_BINARY override is not allowed')
assert.ok(statSync(biome).isFile(), 'missing local Biome; run bun install')

const show = (value: unknown) => JSON.stringify(value) ?? 'undefined'

function assertComplexityCap(options: unknown, errors: string[]) {
  const objectOptions = options !== null && typeof options === 'object'
  // Retain the legacy oracle's permissiveness for empty arrays and other falsey values.
  const optionsPresent = objectOptions ? Object.keys(options).length > 0 : Boolean(options)
  assert.ok(
    !optionsPresent || (objectOptions && !Array.isArray(options)),
    'Complexity options must be an object',
  )
  const cap =
    objectOptions && !Array.isArray(options) && 'maxAllowedComplexity' in options
      ? options.maxAllowedComplexity
      : undefined
  if (cap != null && cap !== 15) {
    errors.push(`maxAllowedComplexity is ${show(cap)}, want default 15 (not raised)`)
  }
}

function checkComplexity(complexity: unknown, errors: string[]) {
  if (
    complexity === null ||
    typeof complexity !== 'object' ||
    Array.isArray(complexity) ||
    !('preset' in complexity) ||
    complexity.preset !== 'all'
  ) {
    errors.push(`complexity group is not preset all: ${show(complexity)}`)
    return
  }
  const cog =
    'noExcessiveCognitiveComplexity' in complexity
      ? complexity.noExcessiveCognitiveComplexity
      : undefined
  const objectRule = cog !== null && typeof cog === 'object' && !Array.isArray(cog)
  const level = objectRule ? ('level' in cog ? cog.level : undefined) : cog
  if (level !== 'error') {
    errors.push(`noExcessiveCognitiveComplexity level is ${show(level)}, want error`)
  }
  assertComplexityCap(objectRule && 'options' in cog ? cog.options : undefined, errors)
  if (!('noVoid' in complexity) || complexity.noVoid !== 'off') {
    errors.push('noVoid must stay off: void is the floating-promise marker')
  }
  if (!('useMaxParams' in complexity) || complexity.useMaxParams !== 'off') {
    errors.push('useMaxParams must stay off: isolation coordinates exceed a 4-cap')
  }
}

function pinnedBiomeVersion(): string {
  const packageJson = join(kitRoot, 'package.json')
  const { devDependencies, dependencies } = JSON.parse(readFileSync(packageJson, 'utf8')) as {
    devDependencies?: Record<string, string>
    dependencies?: Record<string, string>
  }
  const pinned = devDependencies?.['@biomejs/biome'] ?? dependencies?.['@biomejs/biome']
  assert.ok(
    typeof pinned === 'string' && /^\d+\.\d+\.\d+$/.test(pinned),
    `@biomejs/biome must be an exact version in package.json, got ${show(pinned)}`,
  )
  const installed = JSON.parse(
    readFileSync(join(kitRoot, 'node_modules/@biomejs/biome/package.json'), 'utf8'),
  ) as { version?: unknown }
  assert.equal(
    installed.version,
    pinned,
    `installed @biomejs/biome is ${show(installed.version)}, want package.json pin ${pinned}`,
  )
  return pinned
}

function assertSchemaMatchesPin(schema: unknown, pinned: string, errors: string[]) {
  if (typeof schema !== 'string') {
    errors.push(`$schema is ${show(schema)}, want a Biome schema URL`)
    return
  }
  const match = /^https:\/\/biomejs\.dev\/schemas\/(\d+\.\d+\.\d+)\/schema\.json$/.exec(schema)
  if (!match) {
    errors.push(
      `$schema is ${show(schema)}, want https://biomejs.dev/schemas/<version>/schema.json matching the pinned @biomejs/biome`,
    )
    return
  }
  if (match[1] !== pinned) {
    errors.push(
      `$schema version is ${match[1]}, want ${pinned} (the pinned @biomejs/biome). Update biome.json when bumping Biome.`,
    )
  }
}

function assertConfig() {
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  const parsed = JSON.parse(decoder.decode(readFileSync(config))) as {
    $schema?: unknown
    linter?: { rules?: unknown }
  }
  const rules = parsed.linter?.rules
  assert.ok(
    rules !== null && typeof rules === 'object' && !Array.isArray(rules),
    'Biome rules must be an object',
  )
  const {
    suspicious,
    complexity,
    nursery,
  }: {
    suspicious?: unknown
    complexity?: unknown
    nursery?: unknown
  } = rules as {
    suspicious?: unknown
    complexity?: unknown
    nursery?: unknown
  }
  let anyLevel: unknown
  if (Object.hasOwn(rules, 'suspicious')) {
    assert.ok(
      suspicious !== null && typeof suspicious === 'object' && !Array.isArray(suspicious),
      'Biome suspicious group must be an object',
    )
    anyLevel = 'noExplicitAny' in suspicious ? suspicious.noExplicitAny : undefined
  }
  const errors: string[] = []
  const pinned = pinnedBiomeVersion()
  assertSchemaMatchesPin(parsed.$schema, pinned, errors)
  if (anyLevel !== 'error') errors.push(`noExplicitAny is ${show(anyLevel)}, want error`)
  checkComplexity(complexity, errors)
  if (nursery != null)
    errors.push(`nursery must stay unset (noise not tenable), got ${show(nursery)}`)
  assert.equal(errors.length, 0, errors.join('\n'))
}

const suite = createSuite('CP-BIOME summary')
const tmp = tempDir('cp-biome-')
try {
  // These plants exercise global rules, not project- or path-dependent rules.
  const fixtureConfig = join(tmp, 'biome.json')
  copyFileSync(config, fixtureConfig)
  copyFileSync(join(kitRoot, '.gitignore'), join(tmp, '.gitignore'))
  suite.test('biome.json contract', assertConfig)
  writeFileSync(join(tmp, 'any.ts'), 'export const x: any = 1\n')
  writeFileSync(
    join(tmp, 'any-ignored.ts'),
    `// biome-ignore lint/suspicious/noExplicitAny: fixture duck-type — DEBT:demo-any
export const x: any = 1
`,
  )
  // Sixteen sequential ifs: one over the default cap.
  writeFileSync(
    join(tmp, 'hot.ts'),
    [
      'export function hot(n: number): number {',
      ...Array.from({ length: 16 }, (_, i) => `  if (n === ${i}) return ${i}`),
      '  return -1',
      '}\n',
    ].join('\n'),
  )
  writeFileSync(
    join(tmp, 'void.ts'),
    `export function discard(p: Promise<unknown>): void {
  void p
}
`,
  )
  writeFileSync(
    join(tmp, 'params.ts'),
    `export function coords(a: number, b: number, c: number, d: number, e: number): number {
  return a + b + c + d + e
}
`,
  )

  function check(name: string, expected: number, file: string) {
    const { code, stdout } = run(
      process.execPath,
      [
        '--no-env-file',
        `--config=${join(kitRoot, 'config/kit/bunfig.gates.toml')}`,
        'run',
        biome,
        'check',
        '--config-path',
        fixtureConfig,
        join(tmp, file),
      ],
      { cwd: tmp, mergeOutput: true },
    )
    suite.test(name, () => assert.equal(code, expected, stdout))
    return stdout
  }

  console.log('== CP-BIOME plants ==')
  const any = check('unignored any is an error without --error-on-warnings', 1, 'any.ts')
  suite.test('any diagnostic category', () =>
    assert.ok(any.includes('lint/suspicious/noExplicitAny'), any),
  )
  check('DEBT-ignored any stays silent', 0, 'any-ignored.ts')
  const hot = check('cognitive complexity 16 is an error', 1, 'hot.ts')
  suite.test('complexity diagnostic category', () =>
    assert.ok(hot.includes('lint/complexity/noExcessiveCognitiveComplexity'), hot),
  )
  const voidOutput = check('void floating-promise marker is allowed', 0, 'void.ts')
  suite.test('noVoid stays off', () =>
    assert.ok(!voidOutput.includes('lint/complexity/noVoid'), voidOutput),
  )
  const params = check('5 isolation-style params are allowed', 0, 'params.ts')
  suite.test('useMaxParams stays off', () =>
    assert.ok(!params.includes('lint/complexity/useMaxParams'), params),
  )
  suite.finish()
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
