// Write the local, read-only surface gallery to .gallery/index.html. Usage: bun run gallery
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { collectCheckout } from './collect.ts'
import { galleryDocument } from './document.ts'
import { writeGallery } from './output.ts'

if (process.argv.length > 2) {
  console.error('usage: bun run gallery')
  process.exit(2)
}
const root = resolve(import.meta.dirname, '../../..')
const file = join(root, '.gallery', 'index.html')
const data = await collectCheckout(root)
try {
  writeGallery(file, galleryDocument(data))
} catch (error) {
  console.error(`gallery: ${(error as Error).message}`)
  process.exit(1)
}
const owners = [...new Set(data.entries.map(({ owner }) => owner))]
console.log(`gallery: ${data.entries.length} surfaces from ${owners.join(', ')}`)
console.log(`gallery: open ${pathToFileURL(file).href}`)
