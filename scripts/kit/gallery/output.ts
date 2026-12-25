import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { GALLERY_MARKER } from './document.ts'

export const GUIDANCE_MARKER = '<!-- generator: kit-visual-guidance -->'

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

/**
 * Remove the previous guidance before loading any renderer, so a failed build leaves no stale
 * rules. This module must stay free of renderer imports.
 */
export function discardGuidance(file: string) {
  if (!existsSync(file)) return
  if (!readFileSync(file, 'utf8').startsWith(GUIDANCE_MARKER))
    throw new Error(`${file} exists and is not generated guidance; move it before building`)
  rmSync(file)
}

/** Created exclusively: a file that appeared since the discard is never overwritten. */
export function writeGuidance(file: string, text: string) {
  writeFileSync(file, text, { flag: 'wx' })
}
