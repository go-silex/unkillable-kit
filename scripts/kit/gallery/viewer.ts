/// <reference lib="dom" />
import type { GalleryData } from './collect.ts'

/**
 * Mount the read-only gallery in a browser container. Self-contained on purpose: the local
 * document inlines this function's source, and the design catalog imports it as a module.
 * Choices change only the preview. Previews run in frames sandboxed without same-origin, form or
 * top-navigation rights, under an added policy that refuses network requests and form submission.
 */
export function mountGallery(
  container: HTMLElement,
  data: GalleryData,
  { syncHash = false }: { syncHash?: boolean } = {},
) {
  const policy =
    "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; form-action 'none'; base-uri 'none'"
  // Width order is the choice order: the first row is the canonical viewport.
  const viewportSizes = [
    ['390', 844],
    ['768', 1024],
    ['1440', 900],
  ] as const
  const viewportChoices = viewportSizes.map(([value]): [string, string] => [value, `${value} px`])
  const viewportHeight: Record<string, number> = Object.fromEntries(viewportSizes)
  const locales: [string, string][] = [
    ['en', 'English'],
    ['fr', 'Français'],
  ]
  const doc = container.ownerDocument
  const element = <K extends keyof HTMLElementTagNameMap>(
    tag: K,
    properties: Partial<HTMLElementTagNameMap[K]> = {},
    ...children: (Node | string)[]
  ) => {
    const node: HTMLElementTagNameMap[K] = doc.createElement(tag)
    Object.assign(node, properties)
    node.append(...children)
    return node
  }
  const select = (label: string, options: [string, string][] = []) => {
    // A select inside its label would add its current value to its accessible name.
    const control = element('select', { ariaLabel: label })
    for (const [value, text] of options) control.append(new Option(text, value))
    return [element('label', {}, label, control), control] as const
  }

  const [surfaceLabel, surface] = select('Surface')
  const [viewportLabel, viewport] = select('Viewport', viewportChoices)
  const [modeLabel, mode] = select('Mode')
  const [localeLabel, locale] = select('Language', locales)
  const [contextLabel, context] = select('Visual context')
  const [formatLabel, format] = select('Format')
  const controls = { surface, viewport, mode, locale, context, format }
  const groups = new Map<string, HTMLOptGroupElement>()
  for (const entry of data.entries) {
    let group = groups.get(entry.group)
    if (!group) {
      group = element('optgroup', { label: entry.group })
      groups.set(entry.group, group)
      surface.append(group)
    }
    group.append(new Option(`${entry.title} — ${entry.owner}`, entry.id))
  }

  const owner = element('dd')
  const source = element('code')
  const note = element('dd')
  const fallback = element('span', { className: 'kit-gallery-badge' })
  const fallbackList = element('p')
  const fallbackDetails = element('details', {}, element('summary', {}, 'Properties'), fallbackList)
  const stage = element('div', { className: 'kit-gallery-stage' })
  const term = (text: string) => element('dt', {}, text)
  container.replaceChildren(
    element(
      'style',
      {},
      `.kit-gallery { color-scheme: light dark; font: 15px/1.5 system-ui, sans-serif; }
.kit-gallery form { display: flex; flex-wrap: wrap; gap: .75rem 1.25rem; padding: .75rem 0; border-block: 1px solid GrayText; }
.kit-gallery label { display: grid; gap: .2rem; font-size: .8rem; font-weight: 600; }
.kit-gallery select { font: inherit; font-weight: 400; min-height: 2.25rem; padding: 0 .4rem; border: 1px solid GrayText; border-radius: .25rem; background: Field; color: FieldText; }
.kit-gallery select:disabled { opacity: .6; }
.kit-gallery :focus-visible { outline: 3px solid Highlight; outline-offset: 2px; }
.kit-gallery dl { display: grid; grid-template-columns: max-content 1fr; gap: .2rem 1rem; margin: .75rem 0; font-size: .85rem; }
.kit-gallery dt { font-weight: 600; }
.kit-gallery dd { margin: 0; overflow-wrap: anywhere; }
.kit-gallery-badge { display: inline-block; padding: 0 .5rem; border: 1px solid currentColor; border-radius: 999px; font-weight: 600; }
.kit-gallery-stage { overflow: auto; padding: 0 0 1rem; }
.kit-gallery iframe { display: block; border: 1px solid GrayText; background: white; }
.kit-gallery pre { margin: 0; padding: 1rem; border: 1px solid GrayText; white-space: pre-wrap; overflow-wrap: anywhere; }`,
    ),
    element(
      'div',
      { className: 'kit-gallery' },
      element(
        'form',
        { ariaLabel: 'Preview options', onsubmit: (event: Event) => event.preventDefault() },
        surfaceLabel,
        viewportLabel,
        modeLabel,
        localeLabel,
        contextLabel,
        formatLabel,
      ),
      element(
        'dl',
        {},
        term('Owner'),
        owner,
        term('Renderer'),
        element('dd', {}, source),
        term('Note'),
        note,
        term('Neutral fallback'),
        element('dd', {}, fallback, fallbackDetails),
      ),
      stage,
    ),
  )

  const fill = (control: HTMLSelectElement, items: [string, string][], wanted: string) => {
    control.replaceChildren(...items.map(([value, text]) => new Option(text, value)))
    control.value = items.some(([value]) => value === wanted) ? wanted : items[0]![0]
    control.disabled = items.length < 2
  }
  // Links keep their markup but point at the preview document itself, so activating one never
  // leaves it, whatever the embedding page allows. A bare `#` would resolve against the
  // embedding page's URL, which a srcdoc frame inherits as its base.
  const inertLinks = (html: string) =>
    html.replace(
      /(<(?:a|area)\b[^>]*?\shref\s*=\s*)("[^"]*"|'[^']*'|[^\s>]+)/gi,
      '$1"about:srcdoc#"',
    )
  const withPolicy = (source: string, stylesheet: number | undefined) => {
    const html = inertLinks(source)
    const head = `<meta http-equiv="Content-Security-Policy" content="${policy}">${
      stylesheet === undefined ? '' : `<style>${data.documents[stylesheet]}</style>`
    }`
    const match = /<head[^>]*>/i.exec(html)
    if (!match) return head + html
    const end = match.index + match[0].length
    return html.slice(0, end) + head + html.slice(end)
  }

  const neutralFallback = (resolution: number | undefined) => {
    if (resolution === undefined)
      return { label: 'Not reported by this renderer', properties: [] as string[] }
    const { provenance } = data.resolutions[resolution]!.identity
    const total = Object.keys(provenance).length
    const properties = Object.keys(provenance).filter((path) => provenance[path] === 'neutral')
    const label =
      properties.length === total
        ? `Entirely neutral: all ${total} identity properties`
        : `${properties.length} of ${total} identity properties`
    return { label, properties }
  }

  const update = () => {
    const entry = data.entries.find(({ id }) => id === surface.value) ?? data.entries[0]!
    for (const option of [...surface.options]) {
      if (!data.entries.some(({ id }) => id === option.value)) option.remove()
    }
    surface.value = entry.id
    // A hash value is kept only when it is already a choice; otherwise the first choice.
    fill(viewport, viewportChoices, viewport.value)
    const modes = entry.modes.map((value): [string, string] => [
      value,
      value === 'light' ? 'Light' : 'Dark',
    ])
    fill(mode, modes, mode.value)
    fill(locale, locales, locale.value)
    fill(
      context,
      entry.contexts.map(({ id, label }) => [id, label]),
      context.value,
    )
    const variant = entry.variants[`${locale.value}/${mode.value}/${context.value}`]!
    const formats: [string, string][] = [['html', 'HTML']]
    if (variant.text !== undefined) formats.push(['text', 'Plain text'])
    fill(format, formats, format.value)
    if (syncHash) {
      const state = Object.entries(controls).map(([name, control]) => [name, control.value])
      history.replaceState(null, '', `#${new URLSearchParams(state)}`)
    }

    owner.textContent = entry.owner
    source.textContent = entry.source
    note.textContent = entry.note ?? '—'
    const { label, properties } = neutralFallback(variant.resolution)
    fallback.textContent = label
    fallbackList.textContent = properties.join(', ')
    fallbackDetails.hidden = !properties.length

    if (format.value === 'text' && variant.text !== undefined) {
      const text = element('pre', { tabIndex: 0, textContent: data.documents[variant.text] })
      text.setAttribute('aria-label', `${entry.title}: plain text`)
      text.style.width = `${viewport.value}px`
      stage.replaceChildren(text)
      return
    }
    const frame = element('iframe', {
      title: `${entry.title}: preview`,
      width: viewport.value,
      height: String(viewportHeight[viewport.value]),
      srcdoc: withPolicy(data.documents[variant.html]!, variant.stylesheet),
    })
    frame.setAttribute('sandbox', 'allow-scripts')
    frame.style.colorScheme = mode.value
    stage.replaceChildren(frame)
  }

  // Stage every hash value, including one the current options do not list yet. update() keeps it
  // only when it is a choice of the resolved surface, so a guidance link can still change context.
  const fromHash = () => {
    const wanted = new URLSearchParams(location.hash.slice(1))
    for (const [name, control] of Object.entries(controls)) {
      const value = wanted.get(name)
      if (value === null) continue
      if (![...control.options].some((option) => option.value === value))
        control.append(new Option(value, value))
      control.value = value
    }
    update()
  }
  for (const control of Object.values(controls)) control.addEventListener('change', update)
  if (syncHash) {
    addEventListener('hashchange', fromHash)
    fromHash()
  } else update()
}
