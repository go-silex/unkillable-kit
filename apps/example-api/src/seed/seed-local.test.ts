import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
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
})
