import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { kitSchemaDir, kitSchemaFiles, readKitSchemaSql } from './kit-schema'

describe('Kit SQL source', () => {
  it('lists the source files in apply order', () => {
    expect(statSync(kitSchemaDir).isDirectory()).toBe(true)
    const files = kitSchemaFiles()
    expect(files[0]).toBe('0001_init.sql')
    expect(files).toEqual([...files].sort())
    for (const file of files) expect(file).toMatch(/^[0-9]{4}_[A-Za-z0-9_.-]+\.sql$/)
  })

  it('reads a source file by its catalog name', () => {
    expect(readKitSchemaSql('0001_init.sql')).toBe(
      readFileSync(join(kitSchemaDir, '0001_init.sql'), 'utf8'),
    )
  })

  it('refuses a name that is not a catalog file name', () => {
    for (const name of ['../package.json', '0001_init.sql/..', 'kit-schema/0001_init.sql', 'x.sql'])
      expect(() => readKitSchemaSql(name)).toThrow(/not a Kit SQL source file name/)
  })
})
