import type { GalleryData } from './collect.ts'
import { mountGallery } from './viewer.ts'

export const GALLERY_MARKER = '<meta name="generator" content="kit-surface-gallery">'

/** The local gallery: one static, self-contained document that loads nothing else. */
export function galleryDocument(data: GalleryData): string {
  const json = JSON.stringify(data).replaceAll('<', '\\u003c')
  // `<\/` reads as `</` in JavaScript strings, templates and regular expressions alike.
  const viewer = mountGallery.toString().replaceAll('</', '<\\/')
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; form-action 'none'; base-uri 'none'">
${GALLERY_MARKER}
<title>Kit surface gallery</title>
<style>:root { color-scheme: light dark; } body { margin: 0 1.25rem; font: 15px/1.5 system-ui, sans-serif; background: Canvas; color: CanvasText; } h1 { font-size: 1.35rem; margin: 1rem 0 .25rem; } header p { margin: 0 0 .75rem; max-width: 70ch; }</style>
</head>
<body>
<header>
<h1>Kit surface gallery</h1>
<p>Read-only previews produced by each surface's own renderer from synthetic data. Choices here change only the preview; nothing is saved, sent or activated.</p>
</header>
<main id="gallery"></main>
<script type="application/json" id="gallery-data">${json}</script>
<script>(${viewer})(document.getElementById('gallery'), JSON.parse(document.getElementById('gallery-data').textContent), { syncHash: true, inlineScripts: true })</script>
</body>
</html>
`
}
