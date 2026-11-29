import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { CHANGELOG_MEDIA_MAX_BYTES } from '../media'

export async function readMedia(source: string): Promise<Uint8Array<ArrayBuffer>> {
  // Opening a FIFO must not block before fstat can reject it.
  const file = await open(source, constants.O_RDONLY | constants.O_NONBLOCK)
  try {
    const stat = await file.stat()
    if (!stat.isFile()) throw new Error('not a regular file')
    const { size } = stat
    if (size > CHANGELOG_MEDIA_MAX_BYTES) throw new Error('file exceeds 50 MiB')

    // One extra byte catches growth without allocating 50 MiB for every small file.
    const bytes = new Uint8Array(size + 1)
    let offset = 0
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset)
      if (bytesRead === 0) return bytes.subarray(0, offset)
      offset += bytesRead
    }
    throw new Error(
      size === CHANGELOG_MEDIA_MAX_BYTES ? 'file exceeds 50 MiB' : 'file grew while reading',
    )
  } finally {
    await file.close()
  }
}
