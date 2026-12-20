import assert from 'node:assert/strict'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmdirSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createSuite, run } from './lib/self-test'

// Wrangler/esbuild used to drop v4 and v4/classic initialization when both
// package.json files said sideEffects: false. Test the emitted worker ESM.
const kitRoot = resolve(import.meta.dir, '../..')
const config = join(kitRoot, 'config/kit/bunfig.gates.toml')
const success = 'test-zod-entry-init: OK'

interface Schema {
  parse(value: unknown): unknown
  safeParse(value: unknown): { success: unknown }
}

function assertSchema(label: string, schema: Schema) {
  assert.ok(
    schema && typeof schema.parse === 'function' && typeof schema.safeParse === 'function',
    `${label} is not a schema`,
  )
  assert.equal(schema.parse(1), 1, `${label} did not accept 1`)
  assert.equal(schema.safeParse(0).success, false, `${label} accepted rejected input 0`)
  assert.equal(schema.safeParse('1').success, false, `${label} accepted non-number "1"`)
}

async function checkBundle(bundle: string | undefined) {
  assert.ok(bundle, 'missing ZOD_ENTRY_BUNDLE')
  // The emitted ESM path is chosen by the isolated Wrangler build at runtime.
  const mod: { eager: Schema; loadRoot(): Promise<Schema> } = await import(
    pathToFileURL(bundle).href
  )
  assertSchema('zod/v4 custom', mod.eager)
  assert.equal(typeof mod.loadRoot, 'function', 'bundle did not export loadRoot')
  const schema = await mod.loadRoot()
  assert.notStrictEqual(schema, mod.eager, 'root schema is the static schema')
  assertSchema('zod root custom', schema)
  console.log(success)
}

function bundleAndCheck() {
  // ADR-0027 D7: use the frozen install of each declared provider.
  const wrangler = join(kitRoot, 'node_modules/.bin/wrangler')
  const zod = join(kitRoot, 'packages/core/node_modules/zod')
  assert.ok(statSync(config).isFile(), `missing ${config}`)
  assert.ok(existsSync(wrangler), `locked wrangler missing at ${wrangler} (do not bunx)`)
  assert.ok(statSync(zod).isDirectory(), `zod is not installed at ${zod}`)
  // A temp dir under the repo could resolve an externalized zod from the worktree.
  const tmp = mkdtempSync('/tmp/zod-entry-init.')
  try {
    assert.ok(
      tmp !== kitRoot && !tmp.startsWith(kitRoot + sep),
      `fixture ${tmp} is inside the repo`,
    )
    // Mirrors the worker's compatibility date but omits nodejs_compat: its
    // unenv inject would emit cloudflare: imports unrelated to this regression.
    const wranglerConfig = join(tmp, 'wrangler.toml')
    writeFileSync(
      wranglerConfig,
      `name = "zod-entry-init"
main = "probe.js"
compatibility_date = "2026-07-01"
workers_dev = false
send_metrics = false
upload_source_maps = false
`,
    )
    const emptyEnv = join(tmp, 'empty.env')
    writeFileSync(emptyEnv, '')
    writeFileSync(
      join(tmp, 'probe.js'),
      `import { custom } from "zod/v4";

function isPositiveNumber(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

export const eager = custom(isPositiveNumber);

export async function loadRoot() {
  // Exercise the root entry from the same bundle as the static v4 entry.
  const root = await import("zod");
  if (typeof root.z?.custom !== "function") {
    throw new Error("zod root dynamic import did not expose z.custom");
  }
  return root.z.custom(isPositiveNumber);
}

export default {
  fetch() {
    return new Response(null, { status: 204 });
  },
};
`,
    )
    mkdirSync(join(tmp, 'node_modules'))
    symlinkSync(zod, join(tmp, 'node_modules/zod'))
    const wranglerEnv: NodeJS.ProcessEnv = {
      ...process.env,
      WRANGLER_SEND_METRICS: 'false',
      CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: 'false',
    }
    for (const key of [
      'CLOUDFLARE_API_TOKEN',
      'CLOUDFLARE_API_KEY',
      'CLOUDFLARE_ACCOUNT_ID',
      'CLOUDFLARE_EMAIL',
    ]) {
      delete wranglerEnv[key]
    }
    const outdir = join(tmp, 'out')
    const bundle = join(outdir, 'probe.js')
    const launch = ['--no-env-file', '--no-install', `--config=${config}`, 'run']
    const built = run(
      process.execPath,
      [
        ...launch,
        wrangler,
        'deploy',
        '--dry-run',
        '--outdir',
        outdir,
        '--config',
        wranglerConfig,
        '--env-file',
        emptyEnv,
      ],
      { cwd: tmp, env: wranglerEnv, mergeOutput: true },
    )
    assert.equal(built.code, 0, `wrangler deploy --dry-run failed\n${built.stdout}`)
    assert.ok(
      existsSync(bundle) && statSync(bundle).isFile(),
      `wrangler did not emit ${bundle}\n${built.stdout}`,
    )

    // Only the emitted ESM can satisfy the schema checks after dropping this link.
    unlinkSync(join(tmp, 'node_modules/zod'))
    rmdirSync(join(tmp, 'node_modules'))
    const env: NodeJS.ProcessEnv = { ...process.env, ZOD_ENTRY_BUNDLE: bundle }
    delete env.NODE_PATH
    const result = run(process.execPath, [...launch, import.meta.path, '--check-bundle'], {
      cwd: tmp,
      env,
      mergeOutput: true,
    })
    assert.equal(result.code, 0, `bundled schema check failed\n${result.stdout}`)
    assert.ok(result.stdout.includes(success), `bundled schema check failed\n${result.stdout}`)
    console.log(result.stdout.replace(/\n+$/, ''))
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

if (process.argv[2] === '--check-bundle') await checkBundle(process.env.ZOD_ENTRY_BUNDLE)
else {
  const suite = createSuite('Zod entry init self-test')
  suite.test('test-zod-entry-init: OK', bundleAndCheck)
  await suite.finish()
}
