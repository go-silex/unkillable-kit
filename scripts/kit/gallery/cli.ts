// Write the local, read-only surface gallery. Usage: bun run gallery [--out <directory>]
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { collectCheckout } from './collect.ts'
import { GALLERY_MARKER, galleryDocument } from './document.ts'

const root = resolve(import.meta.dirname, '../../..')
const args = process.argv.slice(2)
const outIndex = args.indexOf('--out')
if (args.length !== (outIndex < 0 ? 0 : 2) || (outIndex >= 0 && !args[outIndex + 1])) {
  console.error('usage: bun run gallery [--out <directory>]')
  process.exit(2)
}
const out = resolve(outIndex < 0 ? join(root, '.gallery') : args[outIndex + 1]!)
const file = join(out, 'index.html')
// Replace only a page this command wrote; any other index.html stays untouched.
if (existsSync(file) && !readFileSync(file, 'utf8').includes(GALLERY_MARKER)) {
  console.error(`gallery: ${file} exists and is not a surface gallery; choose another --out`)
  process.exit(1)
}
const data = await collectCheckout(root)
mkdirSync(out, { recursive: true })
writeFileSync(file, galleryDocument(data))
const owners = [...new Set(data.entries.map(({ owner }) => owner))]
console.log(`gallery: ${data.entries.length} surfaces from ${owners.join(', ')}`)
console.log(`gallery: open ${pathToFileURL(file).href}`)
