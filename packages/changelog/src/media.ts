/**
 * Changelog media: the extension → MIME table, magic-byte detection and the
 * content-addressed object key. Shared by the catalog validator, the media
 * handler and the upload command, so the three never disagree on a type.
 */

export const CHANGELOG_MEDIA_TYPES = {
  gif: 'image/gif',
  png: 'image/png',
  jpg: 'image/jpeg',
  webp: 'image/webp',
  mp4: 'video/mp4',
  webm: 'video/webm',
} as const

export type ChangelogMediaExtension = keyof typeof CHANGELOG_MEDIA_TYPES
export type ChangelogMediaType = (typeof CHANGELOG_MEDIA_TYPES)[ChangelogMediaExtension]
export const CHANGELOG_MEDIA_KINDS = ['image', 'video'] as const
export type ChangelogMediaKind = (typeof CHANGELOG_MEDIA_KINDS)[number]

/** Largest file the upload command accepts (50 MiB). */
export const CHANGELOG_MEDIA_MAX_BYTES = 50 * 1024 * 1024

export type ParsedMediaKey = {
  hash: string
  extension: ChangelogMediaExtension
  type: ChangelogMediaType
  kind: ChangelogMediaKind
}

const KEY_PATTERN = /^([a-f0-9]{64})\.([a-z0-9]+)$/

function isMediaExtension(value: string): value is ChangelogMediaExtension {
  return Object.hasOwn(CHANGELOG_MEDIA_TYPES, value)
}

export function mediaKind(extension: ChangelogMediaExtension): ChangelogMediaKind {
  return extension === 'mp4' || extension === 'webm' ? 'video' : 'image'
}

/** `<sha256>.<ext>` with an allowed extension, else `null`. */
export function parseMediaKey(key: string): ParsedMediaKey | null {
  const match = KEY_PATTERN.exec(key)
  if (!match) return null
  const [, hash, extension] = match
  if (!(hash && extension && isMediaExtension(extension))) return null
  return { hash, extension, type: CHANGELOG_MEDIA_TYPES[extension], kind: mediaKind(extension) }
}

/** Source file extensions the upload command accepts, by canonical extension. */
const SOURCE_EXTENSIONS: Readonly<Record<string, ChangelogMediaExtension>> = {
  gif: 'gif',
  png: 'png',
  jpg: 'jpg',
  jpeg: 'jpg',
  webp: 'webp',
  mp4: 'mp4',
  m4v: 'mp4',
  webm: 'webm',
}

/** Canonical extension for a file name (`clip.JPEG` → `jpg`), else `null`. */
export function extensionForFileName(fileName: string): ChangelogMediaExtension | null {
  const dot = fileName.lastIndexOf('.')
  if (dot < 0) return null
  const extension = fileName.slice(dot + 1).toLowerCase()
  return Object.hasOwn(SOURCE_EXTENSIONS, extension) ? (SOURCE_EXTENSIONS[extension] ?? null) : null
}

const MP4_BRANDS: Readonly<Record<string, true>> = {
  isom: true,
  iso2: true,
  iso3: true,
  iso4: true,
  iso5: true,
  iso6: true,
  mp41: true,
  mp42: true,
  avc1: true,
  'M4V ': true,
  dash: true,
  mmp4: true,
}

function ascii(bytes: Uint8Array, start: number, length: number): string {
  return String.fromCharCode(...bytes.subarray(start, start + length))
}

function startsWith(bytes: Uint8Array, signature: readonly number[]): boolean {
  return signature.every((byte, i) => bytes[i] === byte)
}

function readEbmlVint(bytes: Uint8Array, start: number, end: number, id = false) {
  const first = bytes[start]
  if (!first || start >= end) return null
  // The first set bit marks the width: 1xxxxxxx is one byte, 01xxxxxx is two, etc.
  const width = Math.clz32(first) - 23
  const next = start + width
  if (next > end || (id && width > 4)) return null
  let value = id ? first : first & (0xff >>> width)
  for (let i = start + 1; i < next; i++) value = value * 256 + bytes[i]!
  // All value bits set denotes an unknown size; the header and its children need sizes.
  if (!id && (!Number.isSafeInteger(value) || value === 2 ** (7 * width) - 1)) return null
  return { value, next }
}

function isWebm(bytes: Uint8Array): boolean {
  if (!startsWith(bytes, [0x1a, 0x45, 0xdf, 0xa3])) return false
  const size = readEbmlVint(bytes, 4, bytes.length)
  if (!size || size.value > bytes.length - size.next) return false
  const end = size.next + size.value
  let webm = false
  for (let offset = size.next; offset < end; ) {
    const id = readEbmlVint(bytes, offset, end, true)
    if (!id) return false
    const child = readEbmlVint(bytes, id.next, end)
    if (!child || child.value > end - child.next) return false
    if (id.value === 0x4282) {
      if (webm || child.value !== 4 || ascii(bytes, child.next, 4) !== 'webm') return false
      webm = true
    }
    offset = child.next + child.value
  }
  return webm
}

/**
 * Type of a media file from its first bytes, else `null`. An MP4 needs a known
 * ISO base media brand (QuickTime and HEIF are refused); a WebM needs the EBML
 * signature and the `webm` doctype in its header.
 */
export function detectMediaExtension(bytes: Uint8Array): ChangelogMediaExtension | null {
  if (bytes.length >= 6 && /^GIF8[79]a$/.test(ascii(bytes, 0, 6))) return 'gif'
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'png'
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return 'jpg'
  if (bytes.length >= 12 && ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 4) === 'WEBP') {
    return 'webp'
  }
  if (bytes.length >= 12 && ascii(bytes, 4, 4) === 'ftyp' && MP4_BRANDS[ascii(bytes, 8, 4)]) {
    return 'mp4'
  }
  if (isWebm(bytes)) return 'webm'
  return null
}

/** Content-addressed key: lowercase hex SHA-256 of the bytes, then the extension. */
export async function mediaKeyFor(
  bytes: Uint8Array<ArrayBuffer>,
  extension: ChangelogMediaExtension,
): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
  const hex = Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('')
  return `${hex}.${extension}`
}
