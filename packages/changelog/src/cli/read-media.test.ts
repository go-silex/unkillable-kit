import { execFileSync } from 'node:child_process'
import { mkdtemp, rm, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CHANGELOG_MEDIA_MAX_BYTES } from '../media'
import { readMedia } from './read-media'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'kit-read-media-'))
})
afterEach(async () => {
  await rm(dir, { force: true, recursive: true })
})

describe('readMedia', () => {
  it('reads only the actual regular-file bytes', async () => {
    const file = join(dir, 'demo.gif')
    const bytes = Uint8Array.of(0x00, 0xff, 0x41)
    await writeFile(file, bytes)
    expect(await readMedia(file)).toEqual(bytes)
  })

  it('rejects a sparse file bigger than the media limit', async () => {
    const file = join(dir, 'huge.gif')
    await writeFile(file, '')
    await truncate(file, CHANGELOG_MEDIA_MAX_BYTES + 1)
    await expect(readMedia(file)).rejects.toThrow('file exceeds 50 MiB')
  })

  it.skipIf(process.platform === 'win32')(
    'rejects a FIFO even when there is no writer',
    async () => {
      const file = join(dir, 'fifo.gif')
      execFileSync('mkfifo', [file])
      await expect(readMedia(file)).rejects.toThrow('not a regular file')
    },
  )
})
