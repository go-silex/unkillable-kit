import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { lockProvenanceRefusal } from './check-lock-provenance'
import { parseJsoncStrict } from './lib/jsonc-strict'
import { testRegistryBases } from './lock-provenance/test-base.fixture'
import { testRegistryCases } from './lock-provenance/test-registry.fixture'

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
        assert.equal((parseJsoncStrict(lock) as Lock).lockfileVersion, 2, 'fresh lock is v2')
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
    const refusal = lockProvenanceRefusal(cwd)
    if (expected) {
      assert.ok(refusal, label)
      assert.match(refusal, expected, label)
    } else {
      assert.equal(refusal, undefined, label)
    }
    count++
  }

  verify('fresh Bun v2 lock after clean frozen install; Product policy absent')
  verify(
    'v1 lock uses the same audited layout',
    lock((value) => {
      value.lockfileVersion = 1
    }),
  )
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
      value.lockfileVersion = 4
    }),
    /lockfileVersion must be 1 or 2/,
  )
  verify(
    'scoped override lock version is unaudited',
    lock((value) => {
      value.lockfileVersion = 3
    }),
    /lockfileVersion 3 scoped overrides are not audited/,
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
    'applied extension metadata',
    lock((value) => {
      value.packageExtensions = { [parentRow[0]]: { dependencies: [leaf] } }
    }),
  )
  for (const metadata of [
    [],
    { [parent]: { dependencies: [leaf] } },
    { [parentRow[0]]: { optionalDependencies: [leaf] } },
    { [parentRow[0]]: { dependencies: '^1' } },
    { [parentRow[0]]: { dependencies: [leaf, leaf] } },
  ]) {
    verify(
      'invalid applied extension metadata',
      lock((value) => {
        value.packageExtensions = metadata
      }),
      /bun\.lock packageExtensions/,
    )
  }
  verify(
    'extension dependencies still need an audited range',
    lock((value) => {
      value.packageExtensions = { [parentRow[0]]: { dependencies: [leaf] } }
      value.packages[parent]![2] = { dependencies: { [leaf]: '^2' } }
    }),
    /outside "\^2"/,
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
  for (const [label, setting] of [
    ['certificate setting', 'cafile'],
    ['certificate setting', 'CA'],
    ['TLS setting', 'strict-ssl'],
    ['config location setting', 'userconfig'],
    ['config location setting', 'globalconfig'],
    ['proxy setting', 'proxy'],
    ['proxy setting', 'http-proxy'],
    ['proxy setting', 'https-proxy'],
    ['proxy setting', 'all-proxy'],
    ['proxy setting', 'no-proxy'],
    ['proxy setting', 'noproxy'],
    ['script setting', 'ignore-scripts'],
    ['install mode setting', 'dry-run'],
    ['install mode setting', 'omit'],
    ['install mode setting', 'include'],
    ['workspace source setting', 'link-workspace-packages'],
  ]) {
    verify(`npmrc ${label}`, file('.npmrc', `${setting}=unused\n`), /\.npmrc: .* is not allowed/)
  }
  for (const line of [
    '"color"=true',
    '[example]',
    'color[]=true',
    'color',
    'color=tr\rue',
    'color=true\r\r',
    'color=true\u2028',
    'color=true\u2029',
    'color=true\u0000',
    'color=true\tfalse',
  ]) {
    verify('unparseable .npmrc line', file('.npmrc', `${line}\n`), /\.npmrc:1 cannot be checked/)
  }
  verify(
    'CRLF npmrc',
    file('.npmrc', `# comment\r\ncolor=true\r\n@fixture:registry=${registry}\r\n`),
  )
  verify(
    'case-insensitive npmrc filename',
    file('.NPMRC', 'registry=unused\n'),
    /\.npmrc: registry is not allowed/,
  )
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
    'plain normalized registry and unrelated setting',
    file(
      '.npmrc',
      `\t# comment\n; comment\ncolor\t= true\n  @fixture:registry = ${registry.slice(0, -1)}\n`,
    ),
  )
  verify(
    'scoped registry needs a plain URL',
    file('.npmrc', `@fixture:registry="${registry}"\n`),
    /\.npmrc: @fixture:registry is not listed/,
  )
  function scopedCredential(
    target: string,
    kind = '_authToken',
    value = `\${FIXTURE_TOKEN}`,
  ): Mutation {
    return (files) => {
      const privateRegistry = 'https://packages.example.invalid:8443/Registry/'
      files[productFile] = json({ ...basePolicy, scopes: { '@private': privateRegistry } })
      files['.npmrc'] += `@private:registry=${privateRegistry}\n//${target}:${kind}=${value}\n`
    }
  }
  const credentialTarget = 'PACKAGES.example.invalid:8443/Registry/'
  for (const kind of ['_authToken', '_auth', '_password', 'username']) {
    verify('credential for listed registry', scopedCredential(credentialTarget, kind))
  }
  for (const target of [
    'other.example.invalid:8443/Registry/',
    'packages.example.invalid/Registry/',
    'packages.example.invalid:8443/',
    'packages.example.invalid:8443/Registry/extra/',
    'packages.example.invalid:8443/registry/',
  ]) {
    verify(
      'credential for unlisted registry',
      scopedCredential(target),
      /\.npmrc: .* is not allowed; use the exact registry/,
    )
  }
  verify(
    'credential target needs trailing slash',
    scopedCredential('packages.example.invalid:8443'),
    /add the trailing \/ to the registry credential target/,
  )
  const defaultPortCredential =
    (target: string): Mutation =>
    (files) => {
      const privateRegistry = 'https://packages.example.invalid/'
      files[productFile] = json({ ...basePolicy, scopes: { '@private': privateRegistry } })
      files['.npmrc'] += `@private:registry=${privateRegistry}\n//${target}:_authToken=unused\n`
    }
  verify('credential omits the default port', defaultPortCredential('packages.example.invalid/'))
  verify(
    'credential default port repair',
    defaultPortCredential('packages.example.invalid:443/'),
    /omitting any default port/,
  )
  for (const kind of ['certfile', 'keyfile']) {
    verify(
      'TLS credential file setting',
      scopedCredential(credentialTarget, kind),
      /\.npmrc: .* is not allowed; remove this install setting/,
    )
  }
  for (const value of ['"unused"', "'unused'", 'unused; comment', 'unused# comment']) {
    verify(
      'registry credential value must be plain',
      scopedCredential(credentialTarget, '_authToken', value),
      /\.npmrc: .* needs a plain registry credential value/,
    )
  }
  verify(
    'unrelated setting and comment',
    file('.env', 'APP_ENV="test"\n# BUN_CONFIG_REGISTRY=example.invalid\n'),
  )
  verify('unrelated app proxy setting', file('.env.local', 'APP_API_PROXY="unused"\n'))
  verify('dotenv example is not loaded', file('.env.example', 'HTTP_PROXY=""\n'))
  for (const name of [
    '.ENV',
    '.env.local',
    '.env.production',
    '.env.production.local',
    '.env.development',
    '.env.development.local',
    '.env.test',
    '.env.test.local',
  ]) {
    verify('install dotenv filename', file(name, 'HTTP_PROXY=""\n'), /HTTP_PROXY is not allowed/)
  }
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
  for (const [label, key] of [
    ['registry setting', 'BUN_CONFIG_REGISTRY'],
    ['registry setting', 'NPM_CONFIG_REGISTRY'],
    ['registry setting', 'npm_config_registry'],
    ['verification setting', 'BUN_CONFIG_NO_VERIFY'],
    ['cache setting', 'BUN_INSTALL_CACHE_DIR'],
    ['cache setting', 'BUN_INSTALL'],
    ['config location setting', 'NPM_CONFIG_USERCONFIG'],
    ['script setting', 'npm_config_ignore_scripts'],
    ['cache setting', 'BUN_INSTALL_GLOBAL_STORE'],
    ['cache setting', 'BUN_MANIFEST_CACHE'],
    ['lifecycle environment setting', 'PATH'],
    ['lifecycle environment setting', 'INIT_CWD'],
    ['proxy setting', 'http_proxy'],
    ['proxy setting', 'HTTP_PROXY'],
    ['proxy setting', 'https_proxy'],
    ['proxy setting', 'HTTPS_PROXY'],
    ['proxy setting', 'all_proxy'],
    ['proxy setting', 'ALL_PROXY'],
    ['proxy setting', 'no_proxy'],
    ['proxy setting', 'NO_PROXY'],
    ['TLS setting', 'NODE_TLS_REJECT_UNAUTHORIZED'],
    ['certificate setting', 'NODE_EXTRA_CA_CERTS'],
    ['certificate setting', 'NODE_USE_SYSTEM_CA'],
    ['certificate setting', 'SSL_CERT_FILE'],
    ['certificate setting', 'SSL_CERT_DIR'],
  ]) {
    verify(
      `dotenv ${label}`,
      file('.env.production.local', `  export ${key} = "" # comment\r\n`),
      new RegExp(`\\.env\\.production\\.local: ${key} is not allowed`, 'i'),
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
  for (const entry of ['pkg', 'pkg@^1.0.0', 'pkg@latest', 'pkg@1.0.0 || 2.0.0']) {
    verify(
      `malformed Product release-age exemption ${entry}`,
      (files) => {
        files['config/product/inheritance.json'] = '{}'
        files[productFile] = json({ ...basePolicy, minimumReleaseAgeExcludes: [entry] })
      },
      /config\/product\/lock-policy\.json.*minimumReleaseAgeExcludes\[0\].*not an exact package version/,
    )
  }
  verify(
    'Kit policy must not set release-age exemptions',
    file(kitFile, json({ ...basePolicy, minimumReleaseAgeExcludes: ['pkg@1.0.0'] })),
    /config\/kit\/lock-policy\.json.*unknown policy key "minimumReleaseAgeExcludes"/,
  )
  const withProductAge = json({ ...basePolicy, minimumReleaseAgeExcludes: ['pkg@1.0.0'] })
  verify(
    'unenrolled Kit must not use Product release-age exemptions',
    file(productFile, withProductAge),
    /config\/product\/lock-policy\.json.*minimumReleaseAgeExcludes in bunfig\.toml/,
  )
  verify('enrolled Product may use an exact release-age exemption', (files) => {
    files['config/product/inheritance.json'] = '{}'
    files[productFile] = withProductAge
  })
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
    const missingRow = editInfo({ ...parentInfo, [group]: { '@fixture/missing': '^1' } })
    if (group === 'dependencies') {
      verify(
        'missing required dependency row',
        missingRow,
        /dependencies\.@fixture\/missing has no locked package/,
      )
    } else {
      verify(`missing ${group} row`, missingRow)
    }
    verify(`present ${group} row`, editInfo({ ...parentInfo, [group]: { [leaf]: '^1.0.0' } }))
  }
  verify('resolved peer may be out of range', editInfo({ peerDependencies: { [leaf]: '^2.0.0' } }))
  verify(
    'resolved optional dependency must be in range',
    editInfo({ optionalDependencies: { [leaf]: '^2.0.0' } }),
    /optionalDependencies.*outside "\^2\.0\.0"/,
  )
  verify(
    'resolved peer must match package name',
    editInfo({ peerDependencies: { [leaf]: 'npm:@fixture/other@^1.0.0' } }),
    /peerDependencies.*expected @fixture\/other/,
  )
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
  for (const target of ['next', 'catalog:example']) {
    verify(
      'non-range override leaves range checking to source selection',
      lock((value) => {
        value.overrides = { [leaf]: target }
      }),
    )
  }
  verify(
    'alias override checks target range',
    lock((value) => {
      value.overrides = { [leaf]: `npm:${leaf}@^2` }
    }),
    /outside "\^2"/,
  )
  const overriddenAlias = '@fixture/replacement'
  verify(
    'alias override selects the replacement name',
    lock((value) => {
      value.overrides = { [leaf]: `npm:${overriddenAlias}@1.0.0` }
      value.packages[leaf]![0] = `${overriddenAlias}@1.0.0`
    }),
  )
  verify(
    'alias override still requires the replacement name',
    lock((value) => {
      value.overrides = { [leaf]: `npm:${overriddenAlias}@1.0.0` }
    }),
    /expected @fixture\/replacement/,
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
  testRegistryBases(scratch)
  await testRegistryCases(scratch)
  const unknown = Bun.spawnSync(
    [
      process.execPath,
      '--no-env-file',
      `--config=${config}`,
      '--no-install',
      'run',
      script,
      '--unknown',
    ],
    { env: { LOCK_PROVENANCE_ROOT: scratch } },
  )
  assert.equal(unknown.exitCode, 1)
  assert.match(unknown.stderr.toString(), /unknown arguments.*no arguments or --all/)
} finally {
  rmSync(scratch, { force: true, recursive: true })
}
console.log(
  `PASS ${count} offline lock provenance cases, registry and base cases, and a clean frozen install from a local fixture registry`,
)
