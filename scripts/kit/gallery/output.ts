import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { GALLERY_MARKER } from './document.ts'

/**
 * Write the gallery page, replacing only a page the gallery wrote. A missing file is created
 * exclusively, so a file that appears meanwhile is never overwritten.
 */
export function writeGallery(file: string, html: string) {
  mkdirSync(dirname(file), { recursive: true })
  let existing: string
  try {
    existing = readFileSync(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    writeFileSync(file, html, { flag: 'wx' })
    return
  }
  if (!existing.includes(GALLERY_MARKER))
    throw new Error(`${file} exists and is not a surface gallery; move it before building`)
  writeFileSync(file, html)
}
