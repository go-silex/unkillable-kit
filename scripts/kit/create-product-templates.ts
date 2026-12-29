// Materialize Product-owned CI and optional stdio MCP from Kit contracts.
import { chmodSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { readUtf8 } from './lib/create-product-process'
import type { Job, Step } from './lib/workflow-expressions'

export function validProductName(name: string): boolean {
  return /^[a-z][a-z0-9-]{0,38}$/.test(name) && !name.endsWith('-')
}

function copyTemplate(source: string, target: string) {
  // Match cp: a new file takes source permissions masked by umask; an existing file keeps its mode.
  writeFileSync(target, readFileSync(source), { mode: statSync(source).mode & 0o777 })
}

const WORKFLOWS = '.github/workflows'
const ACTION_PIN =
  /^([ \t]*(?:-[ \t]+)?(?:uses|'uses'|"uses"):[ \t]+)(['"]?)([\w.-]+\/[\w.-]+(?:\/[^/@\s'"]+)*)@([0-9a-f]{40})\2([ \t]+#[ \t]*)(v\d+(?:\.\d+)*(?:[-+][0-9A-Za-z.-]+)?)(?=[ \t]*$)/gm

type Workflow = {
  jobs?: Record<string, Pick<Job, 'uses'> & { steps?: Pick<Step, 'uses'>[] }>
}

function workflowUses(source: string): Set<string> {
  const workflow = Bun.YAML.parse(source) as Workflow | undefined
  const refs = new Set<string>()
  for (const job of Object.values(workflow?.jobs ?? {})) {
    if (job.uses) refs.add(job.uses)
    for (const step of job.steps ?? []) if (step.uses) refs.add(step.uses)
  }
  return refs
}

function materializeProductCi(): void {
  // Dependabot updates live workflows, not the template; Root already enforces one live SHA per action.
  const pins = new Map<string, { sha: string; version: string }>()
  for (const entry of readdirSync(WORKFLOWS, { withFileTypes: true })) {
    if (!(entry.isFile() && /\.ya?ml$/.test(entry.name))) continue
    const source = readUtf8(`${WORKFLOWS}/${entry.name}`)
    const refs = workflowUses(source)
    // Take the comment from the same line as the SHA, only for live references.
    for (const [, , , action, sha, , version] of source.matchAll(ACTION_PIN)) {
      if (action && sha && version && refs.has(`${action}@${sha}`))
        pins.set(action.toLowerCase(), { sha, version })
    }
  }

  const path = 'docs/kit/templates/product-ci.example.yml'
  const template = readUtf8(path)
  const refs = workflowUses(template)
  const workflow = template.replace(
    ACTION_PIN,
    (line, prefix: string, quote: string, action: string, sha: string, comment: string) => {
      const pin = refs.has(`${action}@${sha}`) ? pins.get(action.toLowerCase()) : undefined
      return pin ? `${prefix}${quote}${action}@${pin.sha}${quote}${comment}${pin.version}` : line
    },
  )
  writeFileSync(`${WORKFLOWS}/product-ci.yml`, workflow, { mode: statSync(path).mode & 0o777 })
}

export function materializeProductTemplates(name: string, web: boolean, mcp: boolean): void {
  for (const path of ['scripts/product', 'config/product', 'docs/product', WORKFLOWS])
    mkdirSync(path, { recursive: true })
  materializeProductCi()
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
