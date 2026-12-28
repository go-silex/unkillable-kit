import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  expectedSql,
  getManifest,
  type SchemaFixtures,
  sha,
  writeJson,
} from './kit-schema-self-test'
import type { SelfTestSuite } from './self-test'

// Catalog pins are the SHA-256 of source bytes. A POSIX backslash is a name character, not part of
// that digest; GNU sha256sum's line prefix must not be mixed into the pin.
export function testSchemaPathDigest(suite: SelfTestSuite, fx: SchemaFixtures) {
  const { app, fixtureRoot, invoke } = fx
  const bytes = '-- same bytes\n'
  const file = '0001_pin.sql'

  suite.test('identical bytes match the catalog pin with or without a POSIX backslash', () => {
    const digests: string[] = []
    for (const name of ['plain-digest', 'slash\\digest']) {
      const sourceRoot = `.kit-schema-sync-test-src/${name}`
      const path = join(fixtureRoot, sourceRoot, file)
      assert.equal(path.includes('\\'), name.includes('\\'))
      mkdirSync(join(fixtureRoot, sourceRoot), { recursive: true })
      writeFileSync(path, bytes)
      const digest = sha(path)
      const catalog = join(fixtureRoot, `bs-${name.replaceAll('\\', 'x')}.json`)
      writeJson(catalog, {
        version: 1,
        source_root: sourceRoot,
        modules: [{ id: 'pin', file, set: 'core', kitSha256: digest }],
      })
      const dir = app(`bs-${name.replaceAll('\\', 'x')}`)
      const result = invoke(dir, ['--modules', 'core'], { catalog })
      assert.equal(result.code, 0, result.stdout)
      assert.deepEqual(
        readFileSync(join(dir, 'migrations/0001_kit_pin.sql')),
        expectedSql('pin', path, `${sourceRoot}/${file}`),
      )
      assert.equal(getManifest(dir).modules.pin?.kitSha256, digest)
      const check = invoke(dir, ['--modules', 'core', '--check'], { catalog })
      assert.equal(check.code, 0, check.stdout)
      assert.match(check.stdout, /check ok/)
      digests.push(digest)
    }
    assert.equal(digests[0], digests[1])
    assert.equal(readFileSync(join(fixtureRoot, sourceOf('plain-digest'), file), 'utf8'), bytes)
    assert.equal(readFileSync(join(fixtureRoot, sourceOf('slash\\digest'), file), 'utf8'), bytes)
  })

  suite.test('a POSIX backslash in the product path still adopts identical bytes', () => {
    const sourceRoot = '.kit-schema-sync-test-src/adopt-plain'
    const path = join(fixtureRoot, sourceRoot, file)
    mkdirSync(join(fixtureRoot, sourceRoot), { recursive: true })
    writeFileSync(path, bytes)
    const digest = sha(path)
    const catalog = join(fixtureRoot, 'bs-adopt-plain.json')
    writeJson(catalog, {
      version: 1,
      source_root: sourceRoot,
      modules: [{ id: 'pin', file, set: 'core', kitSha256: digest }],
    })
    const dir = app('bs-adopt\\slash')
    assert.ok(dir.includes('\\'))
    const existing = join(dir, 'migrations/0001_existing.sql')
    writeFileSync(existing, bytes)
    assert.equal(sha(existing), digest)
    const result = invoke(dir, ['--modules', 'core'], { catalog })
    assert.equal(result.code, 0, result.stdout)
    assert.equal(getManifest(dir).modules.pin?.productFile, 'migrations/0001_existing.sql')
    assert.equal(getManifest(dir).modules.pin?.kitSha256, digest)
    assert.equal(readFileSync(existing, 'utf8'), bytes)
    assert.ok(!existsSync(join(dir, 'migrations/0001_kit_pin.sql')))
    assert.ok(!existsSync(join(dir, 'migrations/0002_kit_pin.sql')))
  })
}

function sourceOf(name: string) {
  return `.kit-schema-sync-test-src/${name}`
}
