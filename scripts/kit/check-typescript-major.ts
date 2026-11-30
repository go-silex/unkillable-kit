import { spawnSync } from 'node:child_process'
import { accessSync, constants, lstatSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  assertChildPath,
  assertEntryPath,
  checkedEnvPath,
  defaultLogicalRoot,
  physicalPath,
  resolveLogicalPath,
} from './lib/physical-path'

const gate = 'check-typescript-major'
const pinPattern = /^\^7(?:\.[0-9]+){0,2}$/
const pinSections = ['dependencies', 'devDependencies', 'optionalDependencies'] as const
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
// Dual-install API exceptions must list an exact package key from bun.lock.
const allowedResidualKeys = new Set<string>()

function error(message: string): void {
  console.error(`${gate}: ${message}`)
}

// null means no pin; undefined means the manifest or a pin could not be read.
function readPins(file: string): string[] | null | undefined {
  let bytes: Buffer
  try {
    bytes = readFileSync(file)
  } catch {
    return undefined
  }
  let text: string
  try {
    // Retain a BOM so JSON.parse rejects it; don't replace invalid bytes.
    text = utf8.decode(bytes)
  } catch {
    error(`${resolve(file)} is not valid UTF-8`)
    return undefined
  }
  let data: unknown
  try {
    // The legacy reader accepts non-finite numbers outside pins. Keep strings untouched.
    data = JSON.parse(
      text.replace(/"(?:[^"\\]|\\.)*"|(?:-?Infinity|NaN)/gs, (token) =>
        token.startsWith('"') ? token : 'null',
      ),
    )
  } catch {
    return undefined
  }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    error(`${resolve(file)} must contain a JSON object`)
    return null
  }
  const manifest = data as Partial<Record<(typeof pinSections)[number], unknown>>
  const pins: string[] = []
  for (const section of pinSections) {
    const block = manifest[section]
    if (
      typeof block !== 'object' ||
      block === null ||
      Array.isArray(block) ||
      !Object.hasOwn(block, 'typescript')
    ) {
      continue
    }
    const { typescript: pin } = block as { typescript: unknown }
    if (typeof pin !== 'string' || pin === '' || /[\uD800-\uDFFF]/u.test(pin)) return undefined
    pins.push(pin)
  }
  return pins.length > 0 ? pins : null
}

function checkPins(pins: string[], path: string, leftover: boolean): boolean {
  let valid = true
  for (const pin of pins) {
    // Match the Bash gate's command substitution and nonempty-line checks.
    for (const line of pin.replaceAll('\0', '').split('\n')) {
      if (line === '' || pinPattern.test(line)) continue
      error(`${path}${leftover ? ' leftover' : ''} pin must match exclusive ^7.x (got: ${line})`)
      valid = false
    }
  }
  return valid
}

function workspaceManifest(parent: string, name: Buffer): string | Buffer {
  try {
    return `${parent}/${utf8.decode(name)}/package.json`
  } catch {
    // Check existence using the original bytes, never a replacement-character path.
    return Buffer.concat([Buffer.from(`${parent}/`), name, Buffer.from('/package.json')])
  }
}

function* workspaceManifests(): Generator<string | Buffer> {
  for (const parent of ['packages', 'apps']) {
    let names: Buffer[]
    try {
      names = readdirSync(parent, { encoding: 'buffer' })
    } catch {
      continue
    }
    for (const name of names.sort(Buffer.compare)) {
      if (name[0] === 0x2e) continue
      const path = workspaceManifest(parent, name)
      // lstat includes a dangling manifest symlink, so reading it fails the gate.
      try {
        if (!lstatSync(path, { throwIfNoEntry: false })) continue
      } catch {
        continue
      }
      yield path
    }
  }
}

function isFile(path: string): boolean {
  try {
    return statSync(path, { throwIfNoEntry: false })?.isFile() ?? false
  } catch {
    return false
  }
}

function checkLock(): boolean {
  let lock: string
  try {
    lock = readFileSync('bun.lock', 'utf8')
  } catch (cause) {
    error(`could not read bun.lock (${String(cause)})`)
    lock = ''
  }
  let valid = lock.includes('["typescript@7.')
  if (!valid) error('bun.lock missing positive typescript@7. resolution')
  const residual = /typescript@[56]\./
  for (const line of lock.split('\n')) {
    if (!residual.test(line)) continue
    const key = /"([^"]+)":[\t-\r ]*\["typescript@[56]\./.exec(line)?.[1]
    if (key !== undefined && allowedResidualKeys.has(key)) continue
    error('non-allowlisted typescript@5/6 in bun.lock:')
    console.error(`  ${line}`)
    valid = false
  }
  return valid
}

function checkLocalTsc(): boolean {
  const tsc = './node_modules/.bin/tsc'
  try {
    accessSync(tsc, constants.X_OK)
  } catch {
    return true
  }
  try {
    physicalPath(tsc)
    assertChildPath()
  } catch (cause) {
    error(String(cause))
    return false
  }
  const probe = spawnSync(tsc, ['--version'], {
    encoding: 'utf8',
    stdio: ['inherit', 'pipe', 'ignore'],
  })
  const version = (probe.stdout ?? '').replaceAll('\0', '').replace(/\n+$/, '')
  if (/^Version[\t-\r ]+7\./.test(version)) return true
  error(`local tsc is not 7.x (got: ${version || 'missing'})`)
  return false
}

function checkRootPins(): boolean {
  const rootPins = readPins('package.json')
  if (rootPins) return checkPins(rootPins, 'package.json', false)
  error(
    rootPins === null
      ? 'package.json has no typescript pin (expected exclusive ^7.x)'
      : 'package.json could not parse typescript pin',
  )
  return false
}

function checkWorkspacePins(): number | undefined {
  let valid = true
  let leftoverCount = 0
  for (const manifest of workspaceManifests()) {
    const decodable = typeof manifest === 'string'
    const path = decodable ? manifest : manifest.toString('utf8')
    const pins = decodable ? readPins(path) : undefined
    if (pins === null) continue
    if (pins === undefined) {
      error(`${path} could not parse typescript pin`)
      valid = false
    } else if (checkPins(pins, path, true)) {
      leftoverCount++
    } else {
      valid = false
    }
  }
  return valid ? leftoverCount : undefined
}

function main(): number {
  let root: string
  let cwd: string
  try {
    cwd = physicalPath('.')
    assertEntryPath()
    root =
      checkedEnvPath('TS_MAJOR_ROOT', process.env.TS_MAJOR_ROOT) ||
      defaultLogicalRoot(import.meta.dirname)
  } catch (cause) {
    error(String(cause))
    return 1
  }
  try {
    process.chdir(physicalPath(resolveLogicalPath(root, cwd)))
  } catch (cause) {
    error(`cannot enter ${root} (${String(cause)})`)
    return 1
  }

  if (!isFile('package.json')) {
    error('missing package.json')
    return 1
  }
  const validRoot = checkRootPins()
  const leftoverCount = checkWorkspacePins()

  if (!isFile('bun.lock')) {
    error('bun.lock missing')
    return 1
  }
  const validLock = checkLock()
  const validTsc = checkLocalTsc()
  if (!validRoot || leftoverCount === undefined || !validLock || !validTsc) {
    error('FAILED')
    return 1
  }
  console.log(
    `${gate}: OK (root exclusive ^7; ${leftoverCount} leftover workspace pin(s) match; typescript@7. in lock; no non-allowlisted @5/@6)`,
  )
  return 0
}

process.exitCode = main()
