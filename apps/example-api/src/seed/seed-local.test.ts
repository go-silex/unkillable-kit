import { execFileSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'
import { describe, expect, inject, it } from 'vitest'

const api = join(dirname(fileURLToPath(import.meta.url)), '../..')
const seed = join(api, 'scripts/seed-local.ts')

function seedJson(persist: string) {
  const stdout = execFileSync('bun', ['--no-env-file', seed, '--persist-to', persist, '--json'], {
    cwd: api,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      CLOUDFLARE_CF_FETCH_ENABLED: 'false',
      WRANGLER_SEND_METRICS: 'false',
    },
  })
  return JSON.parse(stdout) as {
    ok: boolean
    db: string
    users: { id: string; created: boolean }[]
  }
}

describe('local seed journal', () => {
  it('keeps seeded rows on the second run after Wrangler migrates an empty store', () => {
    const persist = mkdtempSync(join(tmpdir(), 'seed-local-'))
    try {
      const first = seedJson(persist)
      expect(first.ok).toBe(true)
      expect(first.users.some((user) => user.created)).toBe(true)
      const second = seedJson(persist)
      expect(second.db).toBe(first.db)
      expect(second.users.map((user) => user.id)).toEqual(first.users.map((user) => user.id))
      expect(second.users.every((user) => !user.created)).toBe(true)
    } finally {
      rmSync(persist, { recursive: true, force: true })
    }
  }, 60_000)

  it('rejects a partial database without altering it', () => {
    const persist = mkdtempSync(join(tmpdir(), 'seed-local-partial-'))
    const dir = join(persist, 'v3/d1/miniflare-D1DatabaseObject')
    mkdirSync(dir, { recursive: true })
    const partial = join(dir, 'partial.sqlite')
    const bytes = readFileSync(join(inject('seedSnapshotDir'), 'empty.sqlite'))
    writeFileSync(partial, bytes)
    try {
      expect(() => seedJson(persist)).toThrow(/refusing to replay, skip, or reset/)
      expect(readFileSync(partial)).toEqual(bytes)
      expect(readdirSync(dir).filter((name) => name.endsWith('.sqlite'))).toEqual([
        'partial.sqlite',
      ])
    } finally {
      rmSync(persist, { recursive: true, force: true })
    }
  })

  it('refuses a populated sqliteCache table that LIKE sqlite_% would hide', () => {
    const persist = mkdtempSync(join(tmpdir(), 'seed-local-cache-'))
    const dir = join(persist, 'v3/d1/miniflare-D1DatabaseObject')
    mkdirSync(dir, { recursive: true })
    const path = join(dir, 'example-api-seed.sqlite')
    const sqlite = new Database(path)
    sqlite.exec('CREATE TABLE sqliteCache (id TEXT PRIMARY KEY)')
    sqlite.prepare('INSERT INTO sqliteCache (id) VALUES (?)').run('stay')
    sqlite.close()
    const bytes = readFileSync(path)
    try {
      expect(() => seedJson(persist)).toThrow(/refusing to replay, skip, or reset/)
      expect(readFileSync(path)).toEqual(bytes)
      expect(readdirSync(dir).filter((name) => name.endsWith('.sqlite'))).toEqual([
        'example-api-seed.sqlite',
      ])
    } finally {
      rmSync(persist, { recursive: true, force: true })
    }
  })

  it('refuses an older unjournaled seed file hidden by a newer journal', () => {
    const persist = mkdtempSync(join(tmpdir(), 'seed-local-hidden-'))
    const dir = join(persist, 'v3/d1/miniflare-D1DatabaseObject')
    mkdirSync(dir, { recursive: true })
    const older = join(dir, 'example-api-seed.sqlite')
    const hidden = new Database(older)
    hidden.exec('CREATE TABLE kept (id TEXT PRIMARY KEY)')
    hidden.prepare('INSERT INTO kept (id) VALUES (?)').run('stay')
    hidden.close()
    utimesSync(older, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000))
    const newer = join(dir, 'wrangler.sqlite')
    const journal = new Database(newer)
    journal.exec('CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY, name TEXT)')
    journal.close()
    const olderBytes = readFileSync(older)
    const newerBytes = readFileSync(newer)
    try {
      expect(() => seedJson(persist)).toThrow(/refusing to replay, skip, or reset/)
      expect(readFileSync(older)).toEqual(olderBytes)
      expect(readFileSync(newer)).toEqual(newerBytes)
    } finally {
      rmSync(persist, { recursive: true, force: true })
    }
  })
})
