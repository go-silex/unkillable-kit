import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { parseJsoncStrict } from './lib/jsonc-strict'

const parent = '@fixture/parent'
const leaf = '@fixture/leaf'
const kitFile = 'config/kit/lock-policy.json'
const productFile = 'config/product/lock-policy.json'
const basePolicy = { sources: [], scopes: {}, trustedDependencies: [] }
const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`

function put(root: string, path: string, text: string) {
  const target = join(root, path)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, text)
}

async function acceptedBase(scratch: string) {
  const root = join(scratch, 'install')
  const home = join(scratch, 'home')
  mkdirSync(home)
  const tarballs = new Map<string, Buffer>()
  for (const name of [parent, leaf]) {
    const folder = join(scratch, name)
    const dependencies = name === parent ? { [leaf]: '^1.0.0' } : {}
    put(folder, 'package/package.json', json({ name, version: '1.0.0', dependencies }))
    const tar = Bun.spawnSync(['tar', '-czf', '-', '-C', folder, 'package'])
    assert.equal(tar.exitCode, 0, tar.stderr.toString())
    tarballs.set(name, tar.stdout)
  }
  const fetched = new Set<string>()
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const path = decodeURIComponent(new URL(request.url).pathname)
      for (const [name, tarball] of tarballs) {
        const archive = `/${name}/-/${name.split('/')[1]}-1.0.0.tgz`
        if (path === archive) {
          fetched.add(name)
          return new Response(new Uint8Array(tarball))
        }
        if (path === `/${name}`) {
          return Response.json({
            name,
            'dist-tags': { latest: '1.0.0' },
            versions: {
              '1.0.0': {
                name,
                version: '1.0.0',
                dependencies: name === parent ? { [leaf]: '^1.0.0' } : {},
                dist: {
                  tarball: new URL(archive, request.url).href,
                  integrity: `sha512-${createHash('sha512').update(tarball).digest('base64')}`,
                },
              },
            },
          })
        }
      }
      return new Response('not found', { status: 404 })
    },
  })
  try {
    const policy = { ...basePolicy, scopes: { '@fixture': server.url.href } }
    const files: Record<string, string> = {
      'package.json': json({
        name: 'fixture',
        trustedDependencies: [],
        dependencies: { [parent]: '^1.0.0' },
      }),
      '.npmrc': `@fixture:registry=${server.url.href}\n`,
      [kitFile]: json(policy),
      // Bun preserves v1 when updating an existing lock. Start with an empty v1 lock.
      'bun.lock': json({
        lockfileVersion: 1,
        configVersion: 1,
        workspaces: { '': { name: 'fixture' } },
        packages: {},
      }),
    }
    for (const [file, text] of Object.entries(files)) put(root, file, text)
    for (const [cache, args] of [
      ['seed', []],
      ['clean', ['--frozen-lockfile']],
    ] as const) {
      fetched.clear()
      const child = Bun.spawn([process.execPath, 'install', ...args], {
        cwd: root,
        env: { HOME: home, BUN_INSTALL_CACHE_DIR: join(scratch, cache) },
        stdout: 'pipe',
        stderr: 'pipe',
      })
      const [status, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ])
      assert.equal(status, 0, `${cache}: ${stdout}\n${stderr}`)
      assert.deepEqual(fetched, new Set([parent, leaf]), `${cache}: did not fetch both tarballs`)
      for (const name of fetched) {
        const installed = JSON.parse(
          readFileSync(join(root, 'node_modules', name, 'package.json'), 'utf8'),
        )
        assert.equal(installed.name, name)
      }
      const lock = readFileSync(join(root, 'bun.lock'), 'utf8')
      if (cache === 'seed') {
        files['bun.lock'] = lock
        rmSync(join(root, 'node_modules'), { recursive: true })
      } else {
        assert.equal(lock, files['bun.lock'], 'frozen install changed the lock')
      }
    }
    return { files, policy }
  } finally {
    server.stop(true)
  }
}

type Files = Record<string, string>
type Info = Record<string, unknown>
type Row = [string, string, Info, string]
type Lock = Record<string, unknown> & {
  packages: Record<string, Row>
  workspaces: Record<string, Info>
}
type Mutation = (files: Files, cwd?: string) => void

const scratch = mkdtempSync(join(tmpdir(), 'kit-lock-provenance-'))
const script = join(import.meta.dirname, 'check-lock-provenance.ts')
const config = join(import.meta.dirname, '../../config/kit/bunfig.gates.toml')
let count = 0
try {
  const { files: base, policy } = await acceptedBase(scratch)
  const original = parseJsoncStrict(base['bun.lock']!) as Lock
  const registry = policy.scopes['@fixture']
  const parentRow = original.packages[parent]!
  const leafRow = original.packages[leaf]!
  const parentInfo = parentRow[2]
  const lock =
    (change: (lock: Lock) => void): Mutation =>
    (files) => {
      const updated = structuredClone(original)
      change(updated)
      files['bun.lock'] = json(updated)
    }
  const file =
    (path: string, text?: string): Mutation =>
    (files) => {
      if (text === undefined) delete files[path]
      else files[path] = text
    }
  const editInfo = (info: Info) =>
    lock((value) => {
      value.packages[parent]![2] = info
    })
  function verify(label: string, mutate?: Mutation, expected?: RegExp) {
    const files = { ...base }
    const cwd = mkdtempSync(join(scratch, 'case-'))
    mutate?.(files, cwd)
    for (const [path, text] of Object.entries(files)) put(cwd, path, text)
    const result = Bun.spawnSync(
      [process.execPath, '--no-env-file', `--config=${config}`, '--no-install', 'run', script],
      {
        cwd,
        env: { LOCK_PROVENANCE_ROOT: cwd },
      },
    )
    if (expected) {
      assert.equal(result.exitCode, 1, `${label}: ${result.stdout}\n${result.stderr}`)
      assert.match(result.stderr.toString(), expected, label)
    } else {
      assert.equal(result.exitCode, 0, `${label}: ${result.stdout}\n${result.stderr}`)
      assert.match(result.stdout.toString(), /offline check passed/, label)
    }
    count++
  }

  verify('Bun-generated lock after clean frozen install; Product policy absent')
  verify('unreadable lock', file('bun.lock'), /bun\.lock cannot be read/)
  verify('invalid lock', file('bun.lock', '{'), /bun\.lock cannot be read/)
  verify(
    'duplicate lock key',
    file('bun.lock', base['bun.lock']!.replace('{', '{"lockfileVersion": 1,')),
    /duplicate decoded keys/,
  )
  verify(
    'unsupported lock version',
    lock((value) => {
      value.lockfileVersion = 2
    }),
    /lockfileVersion must be 1/,
  )
  verify(
    'unknown lock key',
    lock((value) => {
      value.extra = true
    }),
    /unknown top-level key "extra"/,
  )
  verify(
    'special property is still an unknown key',
    file('bun.lock', base['bun.lock']!.replace('{', '{"__proto__": null,')),
    /unknown top-level key "__proto__"/,
  )
  verify(
    'package row must be a tuple',
    lock((value) => {
      Reflect.set(value.packages, parent, parent)
    }),
    /parent.*name@spec/,
  )
  verify(
    'invalid row id',
    lock((value) => {
      value.packages[parent]![0] = parent
    }),
    /parent.*name@spec/,
  )
  const otherUrl = 'https://packages.example.invalid/parent.tgz'
  const otherSource = lock((value) => {
    value.packages[parent]![1] = otherUrl
  })
  verify(
    'unlisted source',
    otherSource,
    /parent.*source is not listed.*config\/kit\/lock-policy\.json/,
  )
  const sourcePolicy = {
    ...basePolicy,
    sources: [{ id: parentRow[0], url: otherUrl, integrity: parentRow[3] }],
  }
  verify('same source explicitly allowed by Product', (files) => {
    otherSource(files)
    files[productFile] = json(sourcePolicy)
  })
  verify(
    'registry tuple with trailing data',
    lock((value) => {
      Reflect.set(value.packages, parent, [...parentRow, null])
    }),
    /parent.*invalid package tuple/,
  )
  verify(
    'registry tuple without integrity slot',
    lock((value) => {
      Reflect.set(value.packages, parent, parentRow.slice(0, 3))
    }),
    /parent.*invalid package tuple/,
  )
  verify(
    'listed source with moved integrity slot',
    (files) => {
      lock((value) => {
        Reflect.set(value.packages, parent, [
          parentRow[0],
          otherUrl,
          parentInfo,
          null,
          parentRow[3],
        ])
      })(files)
      files[productFile] = json(sourcePolicy)
    },
    /parent.*invalid package tuple/,
  )
  verify(
    'source with unlisted integrity',
    (files) => {
      lock((value) => {
        value.packages[parent]![1] = otherUrl
        value.packages[parent]![3] = 'sha512-ZGlmZmVyZW50'
      })(files)
      files[productFile] = json(sourcePolicy)
    },
    /parent.*source is not listed/,
  )
  verify(
    'default registry row',
    lock((value) => {
      value.packages[parent]![1] = ''
    }),
  )
  for (const [spec, tag, integrity = ''] of [
    ['git+https://example.invalid/pkg#abc', 'abc'],
    ['github:demo/pkg#abc', 'demo-pkg-abc', parentRow[3]],
    ['file:./pkg'],
    ['link:./pkg'],
    ['https://example.invalid/pkg.tgz', undefined, parentRow[3]],
    ['./pkg.tgz'],
  ] as const) {
    const id = `${parent}@${spec}`
    const tuple = [id, parentInfo]
    if (tag) tuple.push(tag)
    if (integrity) tuple.push(integrity)
    const nonRegistryRow = lock((value) => {
      Reflect.set(value.packages, parent, tuple)
    })
    verify(`unlisted non-registry source ${spec}`, nonRegistryRow, /parent.*source is not listed/)
    verify(`listed non-registry source ${spec}`, (files) => {
      nonRegistryRow(files)
      files[productFile] = json({ ...basePolicy, sources: [{ id, url: '', integrity }] })
    })
  }
  verify(
    'npm alias id is not a canonical row',
    lock((value) => {
      value.packages[parent]![0] = `${parent}@npm:some-pkg@1.0.0`
    }),
    /parent.*invalid package tuple/,
  )
  const workspaceRow = lock((value) => {
    Reflect.set(value.packages, '@fixture/workspace', [
      '@fixture/workspace@workspace:packages/demo',
    ])
  })
  verify('unlisted workspace path', workspaceRow, /workspace.*does not name a valid workspace path/)
  verify(
    'declared workspace path',
    lock((value) => {
      value.workspaces['packages/demo'] = { name: '@fixture/workspace' }
      Reflect.set(value.packages, '@fixture/workspace', [
        '@fixture/workspace@workspace:packages/demo',
      ])
    }),
  )

  verify(
    'default registry setting',
    file('.npmrc', '  registry = "https://example.invalid/" # comment\n'),
    /\.npmrc: registry is not allowed/,
  )
  verify('cache setting', file('.npmrc', 'cache = "./cache"\n'), /\.npmrc: cache is not allowed/)
  verify(
    'scope not in policy',
    file(kitFile, json(basePolicy)),
    /\.npmrc: @fixture:registry is not listed.*config\/kit\/lock-policy\.json/,
  )
  const productRegistry = 'https://packages.example.invalid/'
  const productScopeSetting = file('.npmrc', `@fixture:registry=${productRegistry}\n`)
  verify(
    'scope allowed but registry differs',
    productScopeSetting,
    /\.npmrc: @fixture:registry is not listed/,
  )
  verify(
    'Product scope repair names Product policy',
    (files) => {
      productScopeSetting(files)
      files['config/product/inheritance.json'] = '{}'
    },
    /\.npmrc: @fixture:registry is not listed.*config\/product\/lock-policy\.json/,
  )
  verify('Product adds a registry without removing Kit scopes', (files) => {
    productScopeSetting(files)
    files[productFile] = json({ ...basePolicy, scopes: { '@fixture': productRegistry } })
  })
  verify(
    'quoted scope and normalized registry',
    file('.npmrc', `  "@fixture:registry" = "${registry.slice(0, -1)}" ; comment\n`),
  )
  verify(
    'unrelated setting and comment',
    file('.env', 'APP_ENV="test"\n# BUN_CONFIG_REGISTRY=example.invalid\n'),
  )
  verify(
    'unreadable env file',
    (_, cwd) => {
      mkdirSync(join(cwd!, '.env.test'))
    },
    /\.env\.test cannot be read/,
  )
  verify(
    'env file that is not a regular file',
    (_, cwd) => {
      symlinkSync('/dev/null', join(cwd!, '.env'))
    },
    /\.env cannot be read/,
  )
  for (const key of [
    'BUN_CONFIG_REGISTRY',
    'NPM_CONFIG_REGISTRY',
    'npm_config_registry',
    'BUN_INSTALL_CACHE_DIR',
    'BUN_INSTALL',
  ]) {
    verify(
      `root env install setting ${key}`,
      file('.env.untracked', `  export ${key} = "example.invalid" # comment\n`),
      new RegExp(`\\.env\\.untracked: ${key} is not allowed`, 'i'),
    )
  }
  verify(
    'dotenv colon syntax and BOM',
    file('.env.local', '\uFEFFBUN_INSTALL: ""\n'),
    /\.env\.local: BUN_INSTALL is not allowed/,
  )
  verify(
    'dotenv whitespace before assignment',
    file('.env.test', 'BUN_INSTALL_CACHE_DIR \n = ""\n'),
    /\.env\.test: BUN_INSTALL_CACHE_DIR is not allowed/,
  )

  const manifest = JSON.parse(base['package.json']!)
  const trust = { ...basePolicy, trustedDependencies: [parent] }
  verify(
    'missing manifest trust list',
    file('package.json', json({ ...manifest, trustedDependencies: undefined })),
    /package\.json trustedDependencies/,
  )
  verify(
    'wrong manifest trust type',
    file('package.json', json({ ...manifest, trustedDependencies: parent })),
    /package\.json trustedDependencies/,
  )
  verify(
    'unlisted manifest trust',
    file('package.json', json({ ...manifest, trustedDependencies: [parent] })),
    /package\.json trustedDependencies: @fixture\/parent is not listed.*config\/kit\/lock-policy\.json/,
  )
  verify(
    'unlisted lock trust',
    lock((value) => {
      value.trustedDependencies = [parent]
    }),
    /bun\.lock trustedDependencies: @fixture\/parent is not listed/,
  )
  verify(
    'wrong lock trust type',
    lock((value) => {
      value.trustedDependencies = null
    }),
    /bun\.lock trustedDependencies/,
  )
  verify('Product permits explicit trust without replacing Kit scopes', (files) => {
    files[productFile] = json(trust)
    files['package.json'] = json({ ...manifest, trustedDependencies: [parent] })
    lock((value) => {
      value.trustedDependencies = [parent]
    })(files)
  })
  verify(
    'unknown Product policy key',
    file(productFile, json({ ...basePolicy, extra: true })),
    /lock-policy\.json cannot be read: unknown policy key/,
  )
  verify(
    'wrong policy type',
    file(productFile, json({ ...basePolicy, scopes: [] })),
    /lock-policy\.json cannot be read: scopes must be an object/,
  )
  verify(
    'duplicate trusted exception',
    file(productFile, json({ ...basePolicy, trustedDependencies: [parent, parent] })),
    /lock-policy\.json cannot be read: duplicate trustedDependencies/,
  )
  verify(
    'duplicate source exception',
    file(
      productFile,
      json({ ...sourcePolicy, sources: [...sourcePolicy.sources, ...sourcePolicy.sources] }),
    ),
    /lock-policy\.json cannot be read:.*duplicate sources entry/,
  )
  verify(
    'duplicate policy key',
    file(productFile, '{"sources":[],"sources":[],"scopes":{},"trustedDependencies":[]}'),
    /lock-policy\.json cannot be read:.*duplicate decoded keys/,
  )

  for (const group of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
    verify(
      `missing ${group} row`,
      editInfo({ ...parentInfo, [group]: { '@fixture/missing': '^1' } }),
      new RegExp(`${group}\\.@fixture/missing has no locked package`),
    )
    verify(`present ${group} row`, editInfo({ ...parentInfo, [group]: { [leaf]: '^1.0.0' } }))
  }
  verify(
    'absent optional peer',
    editInfo({
      ...parentInfo,
      peerDependencies: { '@fixture/optional': '^1' },
      optionalPeers: ['@fixture/optional'],
    }),
  )
  verify(
    'wrong resolved name',
    lock((value) => {
      value.packages[leaf]![0] = '@fixture/other@1.0.0'
    }),
    /resolves to @fixture\/other, expected @fixture\/leaf/,
  )
  verify('out of range', editInfo({ dependencies: { [leaf]: '^2.0.0' } }), /outside "\^2\.0\.0"/)
  verify(
    'malformed override',
    lock((value) => {
      value.overrides = { [leaf]: 1 }
    }),
    /overrides.*leaf.*string spec/,
  )
  verify(
    'root override used',
    lock((value) => {
      value.overrides = { [leaf]: '^2.0.0' }
    }),
    /outside "\^2\.0\.0"/,
  )
  verify(
    'compatible root override',
    lock((value) => {
      value.overrides = { [leaf]: '~1.0.0' }
    }),
  )
  verify(
    'alias resolves a distinct target',
    lock((value) => {
      value.packages[parent]![2] = { dependencies: { '@fixture/alias': `npm:${leaf}@^1.0.0` } }
      value.packages['@fixture/alias'] = leafRow
      delete value.packages[leaf]
    }),
  )
  verify(
    'alias checks target range',
    editInfo({ dependencies: { [leaf]: `npm:${leaf}@^2.0.0` } }),
    /outside "\^2\.0\.0"/,
  )
  verify(
    'alias checks target name',
    editInfo({ dependencies: { [leaf]: 'npm:@fixture/other@^1.0.0' } }),
    /expected @fixture\/other/,
  )
  for (const spec of ['*', 'next-2', 'catalog:demo'])
    verify(`name-only ${spec}`, editInfo({ dependencies: { [leaf]: spec } }))
  verify(
    'workspace specs left to range gate',
    editInfo({
      ...parentInfo,
      devDependencies: {},
      peerDependencies: { '@fixture/workspace': 'workspace:*' },
    }),
  )
  verify(
    'nested row is preferred over hoisted',
    lock((value) => {
      value.packages[`${parent}/${leaf}`] = [`${leaf}@2.0.0`, '', {}, leafRow[3]]
    }),
    /resolves to "2\.0\.0" outside/,
  )
  verify(
    'nested row accepted when in range',
    lock((value) => {
      value.packages[`${parent}/${leaf}`] = leafRow
      delete value.packages[leaf]
    }),
  )
  verify(
    'dependency resolves at the nearest ancestor',
    lock((value) => {
      const middle = '@fixture/middle'
      value.packages[parent]![2] = { dependencies: { [middle]: '^1.0.0' } }
      value.packages[`${parent}/${middle}`] = [
        `${middle}@1.0.0`,
        '',
        { dependencies: { [leaf]: '^1.0.0' } },
        leafRow[3],
      ]
      value.packages[`${parent}/${leaf}`] = leafRow
      delete value.packages[leaf]
    }),
  )
  verify('unreachable lock row', editInfo({}), /leaf.*unreachable from workspaces/)
  verify(
    'workspace resolves its own nested scoped row',
    lock((value) => {
      value.workspaces[''] = { name: 'fixture' }
      value.workspaces['packages/demo'] = {
        name: '@fixture/workspace',
        devDependencies: { [parent]: '^1' },
      }
      value.packages[`@fixture/workspace/${parent}`] = parentRow
      delete value.packages[parent]
    }),
  )
} finally {
  rmSync(scratch, { force: true, recursive: true })
}
console.log(
  `PASS ${count} lock provenance checks and a clean frozen install from a local fixture registry`,
)
