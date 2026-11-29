// Materialize Product-owned CI and optional stdio MCP from Kit contracts.
import { chmodSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { readUtf8 } from './lib/create-product-process'

export function validProductName(name: string): boolean {
  return /^[a-z][a-z0-9-]{0,38}$/.test(name) && !name.endsWith('-')
}

function copyTemplate(source: string, target: string) {
  // Match cp: a new file takes source permissions masked by umask; an existing file keeps its mode.
  writeFileSync(target, readFileSync(source), { mode: statSync(source).mode & 0o777 })
}

export function materializeProductTemplates(name: string, web: boolean, mcp: boolean): void {
  for (const path of ['scripts/product', 'config/product', 'docs/product', '.github/workflows'])
    mkdirSync(path, { recursive: true })
  // The maintained consumer templates are the CI and validation source of truth.
  copyTemplate('docs/kit/templates/product-ci.example.yml', '.github/workflows/product-ci.yml')
  const validate = readUtf8('docs/kit/templates/product-validate.example.sh')
  const lines = validate.split('\n')
  if (lines.at(-1) === '') lines.pop()
  const validateOutput = lines
    .filter((line) => web || !line.includes('apps/<product>-web'))
    .map((line) => line.replaceAll('<product>', name))
    .map((line) => `${line}\n`)
    .join('')
  const script = 'scripts/product/validate.sh'
  writeFileSync(script, validateOutput)
  chmodSync(script, statSync(script).mode | (0o111 & ~process.umask()))
  writeFileSync(
    'config/product/deploy-gate.json',
    '{"workflows":[".github/workflows/product-ci.yml"]}\n',
  )
  writeFileSync(
    'config/product/coverage-order.txt',
    `high apps/${name}-api\n${web ? `lower apps/${name}-web\n` : ''}${mcp ? `lower apps/${name}-mcp\n` : ''}`,
  )
  writeFileSync(
    'docs/product/AGENTS.md',
    `# Product agent instructions

Product-owned applications live under \`apps/\`. Preserve kit-owned zones and the
inheritance pin; follow \`docs/kit/product-consumer-contract.md\`. Run Root for
workspace quality and \`scripts/product/validate.sh\` for deployment builds and
Product-specific guards.
`,
  )

  if (!mcp) return
  const app = `apps/${name}-mcp`
  for (const path of [`${app}/src`, `${app}/scripts`]) mkdirSync(path, { recursive: true })
  // Compose the stdio example without importing it or copying its hosted OAuth worker.
  writeFileSync(
    `${app}/src/catalogue.ts`,
    readUtf8('apps/mcp-example/src/catalogue.ts')
      .replaceAll('mcp-example', `${name}-mcp`)
      .replaceAll('createExampleCatalogue', 'createProductCatalogue')
      .replaceAll(/Hosted: Worker MCP token props./g, ''),
  )
  writeFileSync(
    `${app}/src/index.ts`,
    readUtf8('apps/mcp-example/src/index.ts')
      .replaceAll('kit-mcp-example', `${name}-mcp`)
      .replaceAll('MCP example', 'Product MCP')
      .replaceAll('createExampleCatalogue', 'createProductCatalogue'),
  )
  writeFileSync(
    `${app}/src/index.test.ts`,
    readUtf8('apps/mcp-example/src/index.test.ts').replaceAll('mcp-example', `${name}-mcp`),
  )
  // Bound subprocess lifetime and strip Product API credentials in the local alias too.
  writeFileSync(
    `${app}/scripts/stdio-smoke.ts`,
    readUtf8('apps/mcp-example/scripts/stdio-smoke.ts')
      .replaceAll('mcp-example', `${name}-mcp`)
      .replaceAll("'bun', ['run', entry]", "'bun', ['--no-env-file', 'run', entry]")
      .replaceAll(
        /^(.*stdio: \['pipe', 'pipe', 'pipe'\],.*)$/gm,
        "$1\n  timeout: 8000,\n  killSignal: 'SIGKILL',",
      )
      .replaceAll(
        /^.* {4}API_KEY:.*$/gm,
        "    API_KEY: '',\n    AUTHORIZATION: '',\n    API_BASE_URL: '',\n    MCP_ALLOWED_HOSTS: '',\n    MCP_ALLOW_NONLOCAL_HOSTS: '',",
      ),
  )
  writeFileSync(
    `${app}/src/stdio.test.ts`,
    `import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

it('serves ping and an unverified identity over stdio JSON-RPC', () => {
  const smoke = fileURLToPath(new URL('../scripts/stdio-smoke.ts', import.meta.url))
  const child = spawnSync('bun', ['--no-env-file', 'run', smoke], {
    encoding: 'utf8',
    timeout: 12_000,
    killSignal: 'SIGKILL',
  })
  if (child.status !== 0) {
    throw new Error(
      \`MCP stdio smoke failed: \${child.error ?? child.signal ?? child.status}\\n\${child.stderr}\`,
    )
  }
  const report = JSON.parse(child.stdout)
  expect(report.ok).toBe(true)
  expect(report.tools).toEqual(['ping', 'whoami'])
  expect(report.ping.isError).not.toBe(true)
  const ping = report.ping.content.find((item: { type: string }) => item.type === 'text')
  expect(JSON.parse(ping.text)).toEqual({ ok: true })
  expect(report.whoami.isError).not.toBe(true)
  expect(report.whoamiParsed).toEqual({
    keyPresent: false,
    verified: false,
    subject: null,
    status: 'missing_key',
  })
}, 15_000)
`,
  )
  copyTemplate('apps/mcp-example/tsconfig.json', `${app}/tsconfig.json`)
  writeFileSync(
    `${app}/package.json`,
    `{
  "name": "@kit/${name}-mcp",
  "version": "0.0.1",
  "private": true,
  "license": "MIT",
  "type": "module",
  "scripts": {
    "dev": "bun run src/index.ts",
    "start": "bun run src/index.ts",
    "typecheck": "bun check --no-script --no-pretty -p tsconfig.json",
    "test": "vitest run",
    "test:coverage": "vitest run --coverage",
    "smoke:stdio": "bun --no-env-file run scripts/stdio-smoke.ts"
  },
  "dependencies": {
    "@kit/mcp": "workspace:*",
    "fastmcp": "^4.26.2",
    "zod": "^4.6.7"
  },
  "devDependencies": {
    "@types/bun": "^1.4.5",
    "@types/node": "^26.6.6",
    "vitest": "^5.1.0"
  }
}
`,
  )
  writeFileSync(
    `${app}/vitest.config.ts`,
    `import { defineConfig } from 'vitest/config'
import { makeCoverage } from '../../packages/config/vitest-coverage.mts'
import { ciMaxWorkers } from '../../packages/config/vitest-workers.mts'

export default defineConfig({
  test: {
    maxWorkers: ciMaxWorkers,
    environment: 'node',
    include: ['src/**/*.test.ts'],
    coverage: makeCoverage('${name}-mcp', {
      statements: 50,
      lines: 50,
      branches: 40,
      functions: 0,
    }),
  },
})
`,
  )
}

if (import.meta.main) {
  try {
    const [name, web, mcp] = process.argv.slice(2)
    if (!name) throw new Error('product name required')
    if (!web) throw new Error('web flag required')
    if (!mcp) throw new Error('mcp flag required')
    if (!validProductName(name)) throw new Error('Invalid product name')
    if (!(['0', '1'].includes(web) && ['0', '1'].includes(mcp)))
      throw new Error('Flags must be 0 or 1')
    materializeProductTemplates(name, web === '1', mcp === '1')
  } catch (error) {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  }
}
