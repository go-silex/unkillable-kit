// Write the local, read-only surface gallery and its guidance to .gallery/. Usage: bun run gallery
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { collectCheckout } from './collect.ts'
import { galleryDocument } from './document.ts'
import { discardGuidance, guidanceDocument, writeGuidance } from './guidance.ts'
import { writeGallery } from './output.ts'

if (process.argv.length > 2) {
  console.error('usage: bun run gallery')
  process.exit(2)
}
const root = resolve(import.meta.dirname, '../../..')
const file = join(root, '.gallery', 'index.html')
const guidance = join(root, '.gallery', 'guidance.md')
try {
  discardGuidance(guidance)
  const data = await collectCheckout(root)
  const text = guidanceDocument(data, root)
  writeGallery(file, galleryDocument(data))
  writeGuidance(guidance, text)
  const owners = [...new Set(data.entries.map(({ owner }) => owner))]
  console.log(`gallery: ${data.entries.length} surfaces from ${owners.join(', ')}`)
  console.log(`gallery: open ${pathToFileURL(file).href}`)
  console.log(`gallery: agents read ${guidance}`)
} catch (error) {
  console.error(`gallery: ${(error as Error).message}`)
  process.exit(1)
}
