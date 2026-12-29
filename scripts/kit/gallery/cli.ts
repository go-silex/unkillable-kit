import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { galleryDocument } from './document.ts'
import { discardGuidance, writeGallery, writeGuidance } from './output.ts'

const htmlOnly = process.argv.length === 3 && process.argv[2] === '--html'
if (process.argv.length > 2 && !htmlOnly) {
  console.error('usage: bun run gallery [--html]')
  process.exit(2)
}
const root = resolve(import.meta.dirname, '../../..')
const guidance = join(root, '.gallery', 'guidance.md')
try {
  if (!htmlOnly) discardGuidance(guidance)
  // Load renderers after the discard so a failed rebuild leaves no stale guidance.
  const { collectCheckout } = await import('./collect.ts')
  const data = await collectCheckout(root)
  const html = galleryDocument(data)
  if (htmlOnly) {
    process.stdout.write(html)
  } else {
    const { guidanceDocument } = await import('./guidance.ts')
    const file = join(root, '.gallery', 'index.html')
    const text = guidanceDocument(data, root)
    writeGallery(file, html)
    writeGuidance(guidance, text)
    const owners = [...new Set(data.entries.map(({ owner }) => owner))]
    console.log(`gallery: ${data.entries.length} surfaces from ${owners.join(', ')}`)
    console.log(`gallery: open ${pathToFileURL(file).href}`)
    console.log(`gallery: agents read ${guidance}`)
  }
} catch (error) {
  console.error(`gallery: ${(error as Error).message}`)
  process.exit(1)
}
