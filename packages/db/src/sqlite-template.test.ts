import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  cloneSqliteTemplate,
  createMigratedSqliteTemplate,
  type MigratedSqliteTemplate,
  type SqliteTemplateClone,
} from '@kit/db/testing'
import type Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

describe('migrated SQLite templates', () => {
  let directory: string
  let clones: SqliteTemplateClone[]

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'kit-db-template-'))
    clones = []
    writeFileSync(
      join(directory, '002-child.sql'),
      `
      CREATE TABLE child (id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES parent(id));
      INSERT INTO parent (name) VALUES ('second');
    `,
    )
    writeFileSync(
      join(directory, '001-parent.sql'),
      `
      CREATE TABLE parent (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
      INSERT INTO parent (name) VALUES ('first');
    `,
    )
    writeFileSync(join(directory, 'ignored.txt'), 'invalid SQL')
  })

  afterEach(() => {
    for (const clone of clones) clone.close()
    rmSync(directory, { recursive: true, force: true })
  })

  function open(template: MigratedSqliteTemplate) {
    const clone = cloneSqliteTemplate(template)
    clones.push(clone)
    return clone
  }

  it('orders migrations, applies through inclusively and refuses a missing filename', () => {
    const partial = open(createMigratedSqliteTemplate(directory, { through: '001-parent.sql' }))
    expect(partial.sqlite.prepare('SELECT name FROM parent ORDER BY id').all()).toEqual([
      { name: 'first' },
    ])
    expect(
      partial.sqlite.prepare("SELECT name FROM sqlite_master WHERE name = 'child'").get(),
    ).toBeUndefined()

    const full = open(createMigratedSqliteTemplate(directory, { through: '002-child.sql' }))
    expect(full.sqlite.prepare('SELECT name FROM parent ORDER BY id').all()).toEqual([
      { name: 'first' },
      { name: 'second' },
    ])
    expect(() => createMigratedSqliteTemplate(directory, { through: 'missing.sql' })).toThrow(
      /missing\.sql/,
    )
    expect(() => createMigratedSqliteTemplate(directory, { through: '' })).toThrow()
  })

  it('reuses snapshots by resolved directory, scope and seed identity', () => {
    let calls = 0
    const seed = (sqlite: Database.Database): undefined => {
      calls++
      sqlite.exec(
        "INSERT INTO child (parent_id) VALUES (1); INSERT INTO parent (name) VALUES ('seed')",
      )
    }
    const first = createMigratedSqliteTemplate(directory, { seed })
    const second = createMigratedSqliteTemplate(join(directory, '.'), { seed })
    expect(second).toBe(first)
    expect(calls).toBe(1)
    expect(open(second).sqlite.prepare('SELECT name FROM parent ORDER BY id').all()).toEqual([
      { name: 'first' },
      { name: 'second' },
      { name: 'seed' },
    ])
    expect(open(second).sqlite.prepare('SELECT parent_id FROM child').all()).toEqual([
      { parent_id: 1 },
    ])

    const otherSeed = (sqlite: Database.Database): undefined => {
      sqlite.exec("INSERT INTO parent (name) VALUES ('other')")
    }
    expect(
      open(createMigratedSqliteTemplate(directory, { seed: otherSeed }))
        .sqlite.prepare('SELECT name FROM parent ORDER BY id')
        .all(),
    ).toEqual([{ name: 'first' }, { name: 'second' }, { name: 'other' }])
    const unseeded = createMigratedSqliteTemplate(directory)
    expect(createMigratedSqliteTemplate(join(directory, '.'), {})).toBe(unseeded)
    expect(open(unseeded).sqlite.prepare('SELECT name FROM parent ORDER BY id').all()).toEqual([
      { name: 'first' },
      { name: 'second' },
    ])
    expect(createMigratedSqliteTemplate(directory, { through: '001-parent.sql' })).not.toBe(
      unseeded,
    )
    const scopedSeed = (sqlite: Database.Database): undefined => {
      sqlite.exec("INSERT INTO parent (name) VALUES ('scoped')")
    }
    const scoped = createMigratedSqliteTemplate(directory, {
      through: '001-parent.sql',
      seed: scopedSeed,
    })
    const all = createMigratedSqliteTemplate(directory, { seed: scopedSeed })
    expect(open(scoped).sqlite.prepare('SELECT name FROM parent ORDER BY id').all()).toEqual([
      { name: 'first' },
      { name: 'scoped' },
    ])
    expect(open(all).sqlite.prepare('SELECT name FROM parent ORDER BY id').all()).toEqual([
      { name: 'first' },
      { name: 'second' },
      { name: 'scoped' },
    ])
    const otherDirectory = join(directory, 'other')
    mkdirSync(otherDirectory)
    writeFileSync(
      join(otherDirectory, '001.sql'),
      "CREATE TABLE parent (name TEXT); INSERT INTO parent VALUES ('different')",
    )
    expect(
      open(createMigratedSqliteTemplate(otherDirectory))
        .sqlite.prepare('SELECT name FROM parent')
        .all(),
    ).toEqual([{ name: 'different' }])
  })

  it('isolates clones, enforces foreign keys and closes idempotently', async () => {
    const template = createMigratedSqliteTemplate(directory)
    const first = open(template)
    const second = open(template)
    await first.d1.prepare('INSERT INTO parent (name) VALUES (?)').bind('clone only').run()
    expect(second.sqlite.prepare('SELECT name FROM parent ORDER BY id').all()).toEqual([
      { name: 'first' },
      { name: 'second' },
    ])
    expect(() => first.sqlite.exec('INSERT INTO child (parent_id) VALUES (999)')).toThrow()
    expect(() => second.sqlite.exec('INSERT INTO child (parent_id) VALUES (999)')).toThrow()
    first.close()
    first.close()
    expect(first.sqlite.open).toBe(false)
    expect(second.sqlite.open).toBe(true)
    expect(open(template).sqlite.prepare('SELECT COUNT(*) AS count FROM parent').get()).toEqual({
      count: 2,
    })
  })

  it('closes failed builds and retries failed seeds and migrations', () => {
    let handle: Database.Database | undefined
    let calls = 0
    const seed = (sqlite: Database.Database): undefined => {
      handle = sqlite
      if (++calls === 1) throw new Error('seed failure')
      sqlite.exec("INSERT INTO parent (name) VALUES ('retried')")
    }
    expect(() => createMigratedSqliteTemplate(directory, { seed })).toThrow('seed failure')
    expect(handle?.open).toBe(false)
    const template = createMigratedSqliteTemplate(directory, { seed })
    expect(handle?.open).toBe(false)
    expect(calls).toBe(2)
    expect(
      open(template).sqlite.prepare('SELECT name FROM parent WHERE name = ?').get('retried'),
    ).toEqual({ name: 'retried' })

    writeFileSync(join(directory, '003-invalid.sql'), 'invalid SQL')
    expect(() => createMigratedSqliteTemplate(directory, { through: '003-invalid.sql' })).toThrow()
    writeFileSync(
      join(directory, '003-invalid.sql'),
      "INSERT INTO parent (name) VALUES ('repaired')",
    )
    const repaired = open(createMigratedSqliteTemplate(directory, { through: '003-invalid.sql' }))
    expect(
      repaired.sqlite.prepare('SELECT name FROM parent WHERE name = ?').get('repaired'),
    ).toEqual({ name: 'repaired' })
  })

  it('supports an empty migration directory', () => {
    rmSync(join(directory, '001-parent.sql'))
    rmSync(join(directory, '002-child.sql'))
    const clone = open(createMigratedSqliteTemplate(directory))
    clone.sqlite.exec('CREATE TABLE fresh (id INTEGER)')
    expect(
      clone.sqlite.prepare("SELECT name FROM sqlite_master WHERE name = 'fresh'").get(),
    ).toEqual({ name: 'fresh' })
  })
})
