export type Attribute = { value: string; quoted: boolean; start: number }
export type Tag = {
  name: string
  start: number
  /** Just after the opening tag. */
  end: number
  /** Whether a browser cannot read this tag in another way. An unclear tag is never edited. */
  clear: boolean
  attributes: Map<string, Attribute>
  /** Content that a browser does not read as markup, for the elements that have it. */
  text?: string
}

const opaque = /^(?:script|style|title|textarea|template|noscript|iframe|xmp|noembed|noframes)$/
const attributePattern =
  /[\s/]*([^\s/>][^\s/>=]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>][^\s>]*)))?/y
const tagEnd = /[\s/]*>/y

/** Read one opening or closing tag, attribute by attribute, as a browser does. */
function readTag(html: string, name: string, start: number, from: number): Tag | undefined {
  const attributes: Tag['attributes'] = new Map()
  let clear = true
  let end = from
  while (true) {
    tagEnd.lastIndex = end
    if (tagEnd.test(html)) return { name, start, end: tagEnd.lastIndex, clear, attributes }
    attributePattern.lastIndex = end
    const match = attributePattern.exec(html)
    if (!match) return undefined
    end = attributePattern.lastIndex
    const [, key, double, single, bare] = match
    const value = double ?? single ?? bare ?? ''
    const quoted = (double ?? single) !== undefined
    // A quote that opens no value here may open one for the reader, and hide what follows.
    if (/["'<=]/.test(key!) || /["'<`]/.test(bare ?? '')) clear = false
    // A repeated attribute has no effect.
    if (!attributes.has(key!.toLowerCase()))
      attributes.set(key!.toLowerCase(), {
        value,
        quoted,
        start: end - value.length - Number(quoted),
      })
  }
}

/**
 * The tags of a page in order. Comments, scripts and the values of attributes are never read as
 * tags. A tag whose end is missing is the last one, and unclear.
 */
export function readTags(html: string): Tag[] {
  const tags: Tag[] = []
  const next = /<!--|<(\/?)([a-z][^\s/>]*)/gi
  for (let found = next.exec(html); found; found = next.exec(html)) {
    const start = found.index
    if (found[0] === '<!--') {
      const end = html.indexOf('-->', start + 2)
      if (end === -1) break
      next.lastIndex = end + 3
      continue
    }
    const name = found[2]!.toLowerCase()
    const tag = readTag(html, name, start, next.lastIndex)
    if (!tag) {
      tags.push({ name, start, end: html.length, clear: false, attributes: new Map() })
      break
    }
    next.lastIndex = tag.end
    if (found[1]) continue
    tags.push(tag)
    if (!opaque.test(name)) continue
    const close = new RegExp(`</${name}(?=[\\s/>])`, 'gi')
    close.lastIndex = tag.end
    const closing = close.exec(html)
    // Everything that follows is its content.
    if (!closing) break
    tag.text = html.slice(tag.end, closing.index)
    next.lastIndex = closing.index
  }
  return tags
}
