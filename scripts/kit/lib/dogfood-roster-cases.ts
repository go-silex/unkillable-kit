import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  copy,
  type Fixture,
  kitIdentity,
  mutateZones,
  requireCase,
  zonesFile,
} from './dogfood-fixture'
import { parseKitRoster } from './kit-apps'

export async function rosterPrefixCases(f: Fixture, docs: string) {
  for (const narrowed of ['apps/example-api/src/', 'apps/', './apps/example-api/']) {
    copy(docs, zonesFile)
    mutateZones(docs, (policy) => {
      policy.protected_prefixes = policy.protected_prefixes.map((entry) =>
        entry === 'apps/example-api/' ? narrowed : entry,
      )
    })
    const message = `protected_prefixes apps entry must be exactly apps/<name>/: ${narrowed}`
    assert.throws(
      () => parseKitRoster(readFileSync(join(docs, zonesFile), 'utf8')),
      (error) => {
        assert.ok(error instanceof Error && error.message.includes(message))
        return true
      },
    )
    if (narrowed === 'apps/example-api/src/') {
      const invalid = await f.zero(docs, kitIdentity)
      requireCase(
        invalid.code !== 0 && invalid.out.includes(message),
        'invalid apps prefix must fail the CLI',
        invalid.out,
      )
    }
  }
}
