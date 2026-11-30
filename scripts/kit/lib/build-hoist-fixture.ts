// Build a three-app hoisting-stable lock fixture with a loopback registry.
import { createHash } from 'node:crypto'
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { gzipSync } from 'node:zlib'

const [rootArg, cacheArg, scannerArg, graphFixture] = process.argv.slice(2)
const root = resolve(rootArg)
const cache = resolve(cacheArg)
const lockPath = join(root, 'bun.lock')

function packageTarball(body: string): Buffer {
  // A single USTAR file in a standard 20-block record (including end padding).
  const tar = Buffer.alloc(20 * 512)
  const octal = (value: number, offset: number, width: number) => {
    tar.write(value.toString(8).padStart(width - 1, '0'), offset, width - 1, 'ascii')
  }
  tar.write('package/package.json')
  octal(0o644, 100, 8)
  octal(0, 108, 8)
  octal(0, 116, 8)
  octal(Buffer.byteLength(body), 124, 12)
  octal(0, 136, 12)
  tar.fill(0x20, 148, 156)
  tar.write('0', 156)
  tar.write('ustar\x0000', 257)
  const checksum = tar.subarray(0, 512).reduce((sum, byte) => sum + byte, 0)
  octal(checksum, 148, 7)
  tar[154] = 0
  tar.write(body, 512)
  const gzip = gzipSync(tar, { level: 9 })
  gzip.writeUInt32LE(Math.floor(Date.now() / 1000), 4)
  gzip[9] = 0xff // Match the fixture's archived gzip header (OS unknown).
  return gzip
}

const packages: Record<string, string[]> = {
  'kit-pin': ['1.0.0', '1.0.1'],
  'kit-meta': ['1.0.0'],
  ...(graphFixture === '--with-graph-packages'
    ? { 'kit-parent': ['1.0.0', '1.0.1'], 'kit-leaf': ['1.0.0'] }
    : {}),
}
const transitiveDependencies = (name: string, version: string) =>
  name === 'kit-parent' && version === '1.0.0' ? { dependencies: { 'kit-pin': '1.0.0' } } : {}
const blobs = new Map<string, Buffer>()
const integrity = new Map<string, string>()
const published = '2025-01-01T00:00:00.000Z'
const tarballPath = (name: string, version: string) => `${name}/-/${name}-${version}.tgz`
for (const [name, versions] of Object.entries(packages)) {
  for (const version of versions) {
    const path = tarballPath(name, version)
    const blob = packageTarball(
      name === 'kit-parent'
        ? JSON.stringify({ name, version, ...transitiveDependencies(name, version) })
        : `{"name": "${name}", "version": "${version}"}`,
    )
    blobs.set(path, blob)
    integrity.set(path, `sha512-${createHash('sha512').update(blob).digest('base64')}`)
  }
}

let registryHits = 0
const registry = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  fetch(request, server): Response {
    const url = new URL(request.url)
    const name = url.pathname.replace(/^\/+|\/+$/g, '')
    registryHits++
    const blob = blobs.get(name)
    if (blob) {
      return new Response(blob as Buffer<ArrayBuffer>, {
        headers: { 'Content-Type': 'application/octet-stream' },
      })
    }
    const versions = Object.hasOwn(packages, name) ? packages[name] : undefined
    if (!versions) return new Response(null, { status: 404 })
    return Response.json({
      name,
      'dist-tags': { latest: versions.at(-1) },
      versions: Object.fromEntries(
        versions.map((version) => {
          const path = tarballPath(name, version)
          return [
            version,
            {
              name,
              version,
              ...transitiveDependencies(name, version),
              dist: { tarball: new URL(path, server.url), integrity: integrity.get(path) },
            },
          ]
        }),
      ),
      time: {
        modified: published,
        created: published,
        ...Object.fromEntries(versions.map((v) => [v, published])),
      },
    })
  },
})

const home = join(root, '.hermetic-home')
const env = {
  PATH: process.env.PATH ?? '/usr/bin:/bin',
  HOME: home,
  XDG_CONFIG_HOME: home,
  TMPDIR: home,
  BUN_INSTALL_CACHE_DIR: cache,
}
const writeJSON = (path: string, value: unknown) =>
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`)

function plantFixture() {
  rmSync(root, { recursive: true, force: true })
  mkdirSync(home, { recursive: true })
  mkdirSync(cache, { recursive: true })
  writeJSON(join(root, 'package.json'), {
    name: 'hoist-root',
    private: true,
    workspaces: ['apps/*'],
    trustedDependencies: [],
    packageManager: `bun@${Bun.version}`,
    // An overrides canary re-resolves and fails on a manifest-less cache.
    dependencies: { 'kit-meta': '1.0.0' },
    overrides: { 'kit-meta': '1.0.0' },
  })
  writeFileSync(
    join(root, 'bunfig.toml'),
    `[install]\nregistry = "${registry.url}"\nminimumReleaseAge = 259200\n`,
  )
  for (const [app, version] of [
    ['a', '1.0.1'],
    ['b', '1.0.0'],
    ['c', '1.0.1'],
  ]) {
    const dir = join(root, 'apps', app)
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      join(dir, 'package.json'),
      `{"name": "${app}", "dependencies": {"kit-pin": "${version}"}}\n`,
    )
  }
  if (!scannerArg) return
  const scanner = resolve(scannerArg)
  const scripts = join(root, 'scripts', 'kit')
  const lib = join(scripts, 'lib')
  mkdirSync(lib, { recursive: true })
  copyFileSync(scanner, join(scripts, 'check-lock-ranges.ts'))
  for (const name of ['jsonc-strict.ts', 'materialize-tree.ts']) {
    const src = join(dirname(scanner), 'lib', name)
    if (existsSync(src)) copyFileSync(src, join(lib, name))
  }
}

async function install(cwd: string, error: string, ...args: string[]) {
  const child = Bun.spawn(['bun', 'install', ...args, '--ignore-scripts'], {
    cwd,
    env,
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: 60_000,
  })
  const [rc, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  if (rc === 0) return
  process.stderr.write(stdout + stderr)
  throw new Error(error)
}

function rewriteHoisting() {
  const lock = Bun.JSONC.parse(readFileSync(lockPath, 'utf8')) as {
    packages: Record<string, unknown[]>
  }
  const rows = Object.values(lock.packages)
  const low = rows.find((row) => row[0] === 'kit-pin@1.0.0')
  const high = rows.find((row) => row[0] === 'kit-pin@1.0.1')
  if (!(low && high)) throw new Error('initial lock missing kit-pin rows')
  const keep = Object.entries(lock.packages).filter(
    ([key]) => key !== 'kit-pin' && !key.endsWith('/kit-pin'),
  )
  lock.packages = {
    ...Object.fromEntries(keep),
    'kit-pin': low,
    'a/kit-pin': high,
    'c/kit-pin': high,
  }
  writeJSON(lockPath, lock)
  return readFileSync(lockPath)
}

async function warmGraphPackages() {
  const warm = `${root}-graph-warmup`
  mkdirSync(warm, { recursive: true })
  copyFileSync(join(root, 'bunfig.toml'), join(warm, 'bunfig.toml'))
  writeJSON(join(warm, 'package.json'), {
    name: 'graph-warmup',
    dependencies: {
      'kit-parent': '1.0.0',
      'kit-parent-next': 'npm:kit-parent@1.0.1',
      'kit-leaf': '1.0.0',
    },
  })
  await install(warm, 'graph fixture manifest cache warmup failed', '--lockfile-only')
  await install(
    warm,
    'graph fixture archive cache warmup failed',
    '--frozen-lockfile',
    '--minimum-release-age',
    '0',
  )
}

try {
  plantFixture()
  await install(root, 'initial lockfile-only failed', '--lockfile-only')
  const before = rewriteHoisting()
  await install(root, 'frozen warmup failed', '--frozen-lockfile', '--minimum-release-age', '0')
  if (graphFixture === '--with-graph-packages') await warmGraphPackages()
  await registry.stop(true)
  if (!readFileSync(lockPath).equals(before)) throw new Error('frozen rewrote lock')

  // Prove ordinary offline keeps bytes and lockfile-only would rewrite.
  await install(root, 'ordinary offline did not keep lock', '--offline')
  if (!readFileSync(lockPath).equals(before)) {
    throw new Error('ordinary offline did not keep lock')
  }
  const writer = `${root}-writer`
  rmSync(writer, { recursive: true, force: true })
  cpSync(root, writer, {
    recursive: true,
    filter: (path) => !['node_modules', '.pkg'].includes(basename(path)),
  })
  await install(
    writer,
    'lockfile-only offline failed',
    '--lockfile-only',
    '--offline',
    '--minimum-release-age',
    '0',
  )
  if (readFileSync(join(writer, 'bun.lock')).equals(before)) {
    throw new Error('lockfile-only did not rewrite hoisting layout')
  }
  console.log('hoist fixture ready')
  console.log('registry_hits', registryHits)
} finally {
  await registry.stop(true)
}
