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
export type ChangelogMediaKind = 'image' | 'video'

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
  return SOURCE_EXTENSIONS[fileName.slice(dot + 1).toLowerCase()] ?? null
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
  if (startsWith(bytes, [0x1a, 0x45, 0xdf, 0xa3]) && ascii(bytes, 0, 64).includes('webm')) {
    return 'webm'
  }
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
