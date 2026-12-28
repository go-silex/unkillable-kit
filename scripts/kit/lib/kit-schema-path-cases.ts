import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  expectedSql,
  getManifest,
  growCatalog,
  type SchemaFixtures,
  sha,
  treeDigest,
} from './kit-schema-self-test'
import type { SelfTestSuite } from './self-test'

// Catalog pins are the SHA-256 of source bytes. A POSIX backslash is a name character, not part of
// that digest; GNU sha256sum's line prefix must not be mixed into the pin.
export function testSchemaPathDigest(suite: SelfTestSuite, fx: SchemaFixtures) {
  const { app, fixtureRoot, invoke } = fx
  const file = '0001_pin.sql'
  const pin = (name: string) =>
    growCatalog(fixtureRoot, name, [['pin', file, 'core', '-- same bytes']])

  suite.test('identical bytes match the catalog pin with or without a POSIX backslash', () => {
    const digests: string[] = []
    for (const name of ['plain-digest', 'slash\\digest']) {
      const { sourceRoot, source, catalog } = pin(name)
      const path = join(source, file)
      const digest = sha(path)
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
      assert.equal(sha(path), digest)
      digests.push(digest)
    }
    assert.equal(digests[0], digests[1])
  })

  suite.test('a POSIX backslash in the product path still adopts identical bytes', () => {
    const { source, catalog } = pin('adopt-plain')
    const path = join(source, file)
    const dir = app('bs-adopt\\slash')
    const existing = join(dir, 'migrations/0001_existing.sql')
    writeFileSync(existing, readFileSync(path))
    const result = invoke(dir, ['--modules', 'core'], { catalog })
    assert.equal(result.code, 0, result.stdout)
    assert.equal(getManifest(dir).modules.pin?.productFile, 'migrations/0001_existing.sql')
    assert.equal(getManifest(dir).modules.pin?.kitSha256, sha(path))
    assert.deepEqual(readFileSync(existing), readFileSync(path))
    assert.ok(!existsSync(join(dir, 'migrations/0001_kit_pin.sql')))
    assert.ok(!existsSync(join(dir, 'migrations/0002_kit_pin.sql')))
    const check = invoke(dir, ['--modules', 'core', '--check'], { catalog })
    assert.equal(check.code, 0, check.stdout)
    assert.match(check.stdout, /check ok/)
  })

  suite.test('a backslash in an adopted basename is refused before any manifest write', () => {
    const { source, catalog } = pin('adopt-bad-name')
    const dir = app('bs-bad-basename')
    writeFileSync(join(dir, 'migrations', '0001_old\\name.sql'), readFileSync(join(source, file)))
    const before = treeDigest(dir)
    const result = invoke(dir, ['--modules', 'core'], { catalog })
    assert.equal(result.code, 1, result.stdout)
    assert.match(result.stdout, /invalid manifest productFile: pin/)
    assert.deepEqual(treeDigest(dir), before)
  })
}
