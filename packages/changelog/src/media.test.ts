import { describe, expect, it } from 'vitest'
import { detectMediaExtension, extensionForFileName, mediaKeyFor, parseMediaKey } from './media'

const bytes = (...values: (number | string)[]): Uint8Array<ArrayBuffer> =>
  new Uint8Array(
    values.flatMap((value) =>
      typeof value === 'string' ? [...value].map((char) => char.charCodeAt(0)) : [value],
    ),
  )

const ebml = (...values: (number | string)[]) => bytes(0x1a, 0x45, 0xdf, 0xa3, ...values)

describe('detectMediaExtension', () => {
  it.each([
    ['gif', bytes('GIF89a', 1, 0)],
    ['gif', bytes('GIF87a')],
    ['png', bytes(0x89, 'PNG', 0x0d, 0x0a, 0x1a, 0x0a, 0)],
    ['jpg', bytes(0xff, 0xd8, 0xff, 0xe0)],
    ['webp', bytes('RIFF', 0, 0, 0, 0, 'WEBPVP8 ')],
    ['mp4', bytes(0, 0, 0, 0x20, 'ftypisom', 0, 0, 2, 0)],
    ['mp4', bytes(0, 0, 0, 0x20, 'ftypmp42')],
    ['webm', ebml(0x8b, 0x42, 0x86, 0x81, 0x01, 0x42, 0x82, 0x84, 'webm')],
    ['webm', ebml(0x40, 0x08, 0x42, 0x82, 0x40, 0x04, 'webm')],
  ])('detects %s', (extension, input) => {
    expect(detectMediaExtension(input)).toBe(extension)
  })

  it.each([
    ['QuickTime', bytes(0, 0, 0, 0x14, 'ftypqt  ')],
    ['HEIF', bytes(0, 0, 0, 0x18, 'ftypheic')],
    ['Matroska', ebml(0x8b, 0x42, 0x82, 0x88, 'matroska')],
    ['Matroska with webm in Void', ebml(0x91, 0x42, 0x82, 0x88, 'matroska', 0xec, 0x84, 'webm')],
    ['webm only in Void', ebml(0x86, 0xec, 0x84, 'webm')],
    ['webm beyond the header', ebml(0x80, 0x42, 0x82, 0x84, 'webm')],
    ['DocType outside the header bound', ebml(0x86, 0x42, 0x82, 0x84, 'webm')],
    ['DocType outside the available bytes', ebml(0x87, 0x42, 0x82, 0x84, 'web')],
    ['longer DocType starting with webm', ebml(0x88, 0x42, 0x82, 0x85, 'webmX')],
    ['truncated header size', ebml(0x40)],
    ['unknown header size', ebml(0xff, 0x42, 0x82, 0x84, 'webm')],
    ['unknown child size', ebml(0x89, 0x42, 0x82, 0x84, 'webm', 0xec, 0xff)],
    ['SVG', bytes('<svg xmlns="http://www.w3.org/2000/svg"/>')],
    ['truncated GIF', bytes('GIF8')],
    ['empty', bytes()],
  ])('refuses %s', (_label, input) => {
    expect(detectMediaExtension(input)).toBeNull()
  })
})

describe('extensionForFileName', () => {
  it('maps accepted source names to the canonical extension', () => {
    expect(extensionForFileName('clips/Demo.JPEG')).toBe('jpg')
    expect(extensionForFileName('a.m4v')).toBe('mp4')
    expect(extensionForFileName('a.webm')).toBe('webm')
  })

  it('refuses other or missing extensions', () => {
    expect(extensionForFileName('a.svg')).toBeNull()
    expect(extensionForFileName('README')).toBeNull()
    expect(extensionForFileName('demo.constructor')).toBeNull()
    expect(extensionForFileName('demo.toString')).toBeNull()
    expect(extensionForFileName('demo.__proto__')).toBeNull()
  })
})

describe('mediaKeyFor / parseMediaKey', () => {
  it('derives the key from the SHA-256 of the bytes', async () => {
    // FIPS 180-2 test vector: SHA-256("abc").
    const hex = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
    const key = await mediaKeyFor(bytes('abc'), 'gif')
    expect(key).toBe(`${hex}.gif`)
    expect(parseMediaKey(key)).toEqual({
      hash: hex,
      extension: 'gif',
      type: 'image/gif',
      kind: 'image',
    })
  })

  it('gives a new key when the bytes change', async () => {
    expect(await mediaKeyFor(bytes('GIF89a', 1), 'gif')).not.toBe(
      await mediaKeyFor(bytes('GIF89a', 2), 'gif'),
    )
  })

  it('classifies videos', () => {
    expect(parseMediaKey(`${'0'.repeat(64)}.webm`)).toMatchObject({
      type: 'video/webm',
      kind: 'video',
    })
  })

  it.each([
    `${'A'.repeat(64)}.gif`,
    `${'a'.repeat(63)}.gif`,
    `${'a'.repeat(64)}.svg`,
    `${'a'.repeat(64)}.gif/../x`,
    `../${'a'.repeat(64)}.gif`,
    `${'a'.repeat(64)}.GIF`,
  ])('refuses %s', (key) => {
    expect(parseMediaKey(key)).toBeNull()
  })
})
