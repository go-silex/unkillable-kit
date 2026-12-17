import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolveVisualIdentity, visualIdentityCss } from '../../../packages/ui/src/visual-identity'
import { exportDesignDocument, importDesignDocument } from './index'

const source = readFileSync(new URL('./fixtures/DESIGN.md', import.meta.url), 'utf8')

function check(description: string, run: () => void) {
  run()
  console.log(`PASS ${description}`)
}

function build(document: string) {
  const imported = importDesignDocument(document)
  const identity = resolveVisualIdentity({ document: imported.layer })
  const hover = imported.components['button-primary-hover']
  const css =
    visualIdentityCss(identity) +
    (hover?.backgroundColor && hover.padding
      ? `.primary-action:hover { background-color: ${hover.backgroundColor}; padding: ${hover.padding}; }\n`
      : '')
  return { imported, identity, css }
}

function front(yaml: string) {
  return `---\nname: Synthetic\n${yaml}\n---\n`
}

check('C1: front matter plus interleaved tokens drive real CSS and a hover rule', () => {
  const { css, imported, identity } = build(source)
  assert.deepEqual(imported.diagnostics, [])
  assert.equal(identity.displayName, 'Glass Fern')
  assert.equal(identity.tokens.spacing.unit, 0.375)
  assert.equal(identity.tokens.radii.base, 0.5625)
  const [light, dark] = css.split('.dark {')
  assert.match(light ?? '', /--background: #fafafa;[\s\S]*--primary: #18455a;/)
  assert.match(dark ?? '', /--background: #121722;[\s\S]*--primary: #b8e3f2;/)
  assert.match(css, /--identity-font-sans: "Field Sans", sans-serif;/)
  assert.match(css, /--identity-spacing-unit: 0\.375rem;/)
  assert.match(css, /--radius: 0\.5625rem;/)
  assert.match(css, /\.primary-action:hover \{ background-color: #0e3344; padding: 0\.375rem; \}/)
  assert.equal(identity.modes.light.colors['chart-1'], '#18455a')
  assert.equal(identity.modes.dark.colors['chart-1'], '#b8e3f2')
  assert.equal(identity.provenance['tokens.spacing.unit'], 'document')
  assert.equal(identity.provenance['modes.light.colors.primary'], 'document')
  assert.equal(identity.provenance['modes.light.colors.muted'], 'neutral')
})

check('C1: a plain fenced document inherits natively without a Product manifest', () => {
  const imported = importDesignDocument(
    '## Layout\n\n```yaml\nname: Plain\nspacing: { unit: 0.5rem }\n```\n',
  )
  const skin = { tokens: { spacing: { unit: 0.25 }, radii: { base: 0.25 } } }
  const identity = resolveVisualIdentity({ skin, document: imported.layer })
  assert.equal(identity.tokens.spacing.unit, 0.5)
  assert.equal(identity.provenance['tokens.spacing.unit'], 'document')
  assert.equal(identity.tokens.radii.base, 0.25)
  assert.equal(identity.provenance['tokens.radii.base'], 'skin')
})

check('C2: prose, commented and nested examples have no effect; changing YAML does', () => {
  const original = build(source)
  const proseOnly =
    source.replace('Aim for quiet contrast.', 'Favor loud contrast; here is literal `<!--`.') +
    '\n<!--\n```yaml\ncolors: { primary: red }\n```\n-->\n' +
    '\n````markdown\n```yaml\ncolors: { primary: red }\n```\n````\n'
  const revised = build(proseOnly.replaceAll('\n', '\r\n'))
  assert.deepEqual(revised.imported.layer, original.imported.layer)
  assert.equal(revised.css, original.css)
  const edited = build(source.replace('#0e3344', '#163247'))
  assert.notEqual(edited.css, original.css)
  assert.match(edited.css, /\.primary-action:hover \{ background-color: #163247;/)
})

check('C2: raw HTML examples are prose, and later YAML still applies', () => {
  const example = '<pre>\n```yaml\nspacing: { base: 1rem }\n```\n</pre>'
  const revised = source.replace('## Typography', `${example}\n\n## Typography`)
  assert.equal(build(revised).css, build(source).css)
  assert.equal(build(revised).identity.tokens.spacing.unit, 0.375)
})

check('C2: yaml fences inside lists and quotes are prose; root fences are tokens', () => {
  const example = '```yaml\nspacing: { base: 1rem }\n```'
  const indent = (spaces: string) => example.replaceAll(/^/gm, spaces)
  const examples = [
    `- Example:\n\n${indent('  ')}`,
    `1. Example:\n${indent('   ')}`,
    `- \`\`\`yaml\n  spacing: { base: 1rem }\n  \`\`\``,
    `> ${example.replaceAll('\n', '\n> ')}`,
    `- Item\n  > ${example.replaceAll('\n', '\n  > ')}`,
  ]
  for (const prose of examples) {
    const revised = build(source.replace('## Typography', `${prose}\n\n## Typography`))
    assert.equal(revised.css, build(source).css, prose)
  }
  // CommonMark keeps a fence indented by up to three spaces at the document root.
  for (const spaces of [' ', '   ']) {
    assert.equal(build(`${front('')}\n${indent(spaces)}\n`).identity.tokens.spacing.unit, 1)
  }
})

check('C2: root yaml is read exactly as written, tabs included', () => {
  const tabbed = '```yaml\nname: Tabs\ndescription: |-\n  First line\n  \tIndented line\n```\n'
  const imported = importDesignDocument(tabbed)
  assert.equal(imported.description, 'First line\n\tIndented line')
  const exported = exportDesignDocument(resolveVisualIdentity(), imported)
  assert.equal(importDesignDocument(exported.text).description, imported.description)
  const indented = '  ```yaml\n  name: Indented\n  description: "a\tb"\n  ```\n'
  assert.equal(importDesignDocument(indented).description, 'a\tb')
  assert.throws(
    () => importDesignDocument('```yaml\nname: Tabs\nspacing:\n\tbase: 0.5rem\n```\n'),
    /YAML block 1: invalid YAML/,
  )
})

check('C2: root yaml keeps trailing line breaks and accepts any CommonMark line ending', () => {
  for (const [kept, expected] of [
    ['```yaml\nname: Kept\ndescription: |+\n  A\n\n```\n', 'A\n\n'],
    ['---\nname: Kept\ndescription: |+\n  A\n\n---\n', 'A\n\n'],
    ['```yaml\nname: Kept\ndescription: |+\n  A\n\n', 'A\n\n'],
    ['```yaml\nname: Kept\ndescription: Last line', 'Last line'],
    [
      '  ~~~yaml\n  name: Kept\n  description: "First\u2028  Second"\n  ~~~\n',
      'First\u2028  Second',
    ],
    [
      '  ```yaml\n  name: Kept\n  description: "First\u2029  Second"\n  ```\n',
      'First\u2029  Second',
    ],
  ]) {
    assert.equal(importDesignDocument(kept).description, expected, kept)
  }
  for (const ending of ['\r', '\r\n']) {
    const document = `---${ending}name: Ends${ending}---${ending}\`\`\`yaml${ending}spacing: { base: 0.5rem }${ending}\`\`\`${ending}`
    assert.equal(build(document).identity.tokens.spacing.unit, 0.5, JSON.stringify(ending))
  }
})

check('C2: an info word that looks like an internal tag is prose', () => {
  for (const word of ['yaml-L3', 'yaml-kit-line-3', 'yml-kit-line-x4']) {
    const example = `\`\`\`${word}\nspacing: { base: 0.5rem }\n\`\`\``
    const revised = build(source.replace('## Typography', `${example}\n\n## Typography`))
    assert.equal(revised.css, build(source).css, word)
  }
})

check('C1: a root yaml fence right after a list item that holds HTML or a fence applies', () => {
  const yaml = '```yaml\nspacing: { base: 0.5rem }\n```\n'
  for (const list of [
    '- Example\n  <div>Preview</div>\n',
    '- ```md\n  Example\n  ```\n',
    '- <!-- note\n  still a comment -->\n',
  ]) {
    assert.equal(build(`${front('')}\n${list}${yaml}`).identity.tokens.spacing.unit, 0.5, list)
  }
})

check('C2: the seven CommonMark HTML block types are prose until their own end', () => {
  const example = '```yaml\nspacing: { base: 1rem }\n```'
  const blocks = [
    `<textarea>\n${example}\n</textarea>`,
    `<!--\n${example}\n-->`,
    `<?example\n${example}\n?>`,
    `<!EXAMPLE\n${example}\n>`,
    `<![CDATA[\n${example}\n]]>`,
    `<div class="example">\n${example}\n</div>`,
    `<x-example data-kind="yaml">\n${example}\n</x-example>`,
  ]
  const after = '\n\n```yaml\nspacing: { base: 0.5rem }\n```\n'
  for (const block of blocks) {
    const { identity } = build(`${front('')}\nIntro.\n\n${block}${after}`)
    assert.equal(identity.tokens.spacing.unit, 0.5, block)
  }
  // A lone tag cannot interrupt a paragraph, so the following fence is top-level YAML.
  const lazy = build(`${front('')}\nIntro\n<x-example>\n${example}\n`)
  assert.equal(lazy.identity.tokens.spacing.unit, 1)
})

check('C2: each section types its values and every reference target', () => {
  const valid = build(
    front(`
colors: { brand: cornflowerblue, line: 'rgb(0 0 0 / 50%)', tone: '#123456' }
spacing: { base: 0.5rem, gap: '{spacing.base}', columns: 12, span: '{spacing.columns}' }
rounded: { md: -0.25em }
typography:
  body: { fontSize: '{spacing.gap}', lineHeight: '{spacing.span}', fontWeight: '600', letterSpacing: -0.02em }`),
  )
  assert.equal(valid.identity.tokens.spacing.unit, 0.5)
  const invalid = [
    ['colors: { primary: 12px }', /colors\.primary: expected a CSS color, got 12px/],
    ['colors: { brand: { tone: notacolor } }', /colors\.brand\.tone: expected a CSS color/],
    ['rounded: { base: "#123456" }', /rounded\.base: expected a px, em or rem dimension,/],
    ['spacing: { gutter: wide }', /spacing\.gutter: expected a px, em or rem dimension or a/],
    [
      'colors: { primary: "{spacing.gap}" }\nspacing: { gap: 12px }',
      /colors\.primary: \{spacing\.gap\} resolves to spacing\.gap, a dimension value; expected a CSS color/,
    ],
    [
      'spacing: { gap: "{colors.brand}" }\ncolors: { brand: "#123456" }',
      /spacing\.gap: .* a color value; expected a px, em or rem dimension or a number/,
    ],
    [
      'rounded: { md: "{spacing.columns}" }\nspacing: { columns: 12 }',
      /rounded\.md: .* a number value; expected a px, em or rem dimension$/,
    ],
    [
      'typography: { body: { fontSize: "{colors.brand}" } }\ncolors: { brand: "#123456" }',
      /typography\.body\.fontSize: .* a color value; expected a px/,
    ],
    [
      'typography: { body: { fontFamily: "{colors.brand}" } }\ncolors: { brand: "#123456" }',
      /typography\.body\.fontFamily: .* expected a string/,
    ],
    ['typography: { body: { fontWeight: bold } }', /body\.fontWeight: expected a numeric font/],
    ['typography: { body: { lineHeight: tall } }', /body\.lineHeight: expected a px, em or rem/],
    [
      'components: { a-hover: { padding: "{colors.brand}" } }\ncolors: { brand: "#123456" }',
      /components\.a-hover\.padding: .* a color value; expected a px/,
    ],
    [
      'components: { a: { typography: "{colors.brand}" } }\ncolors: { brand: "#123456" }',
      /components\.a\.typography: .* expected a typography token reference/,
    ],
    ['components: { a: { typography: bold } }', /components\.a\.typography: expected a typography/],
  ] as const
  for (const [yaml, message] of invalid) assert.throws(() => build(front(yaml)), message)
})

check('C1/C2: pinned-model values that Kit does not project import with diagnostics', () => {
  const { imported, identity } = build(
    front(`
spacing: { base: 0.5rem, columns: '12' }
typography:
  fontSize:
    body: { fontSize: 16px, lineHeight: '1.5' }
  sans: { fontFamily: Field Sans, lineHeight: '{spacing.columns}' }`),
  )
  assert.equal(identity.tokens.spacing.unit, 0.5)
  assert.deepEqual(identity.tokens.typography.sans, ['Field Sans'])
  assert.deepEqual(imported.diagnostics.map(({ path }) => path).sort(), [
    'spacing.columns',
    'typography.fontSize.body',
    'typography.sans.lineHeight',
  ])
})

check('C2: a recognized typography property carrying a mapping fails at its path', () => {
  for (const [yaml, path] of [
    ['typography: { sans: { fontFamily: { primary: A } } }', 'typography.sans.fontFamily'],
    ['typography: { sm: { body: { fontSize: { mobile: 12px } } } }', 'typography.sm.body.fontSize'],
  ] as const) {
    const message = new RegExp(
      `${path.replaceAll('.', '\\.')}: a typography property takes a value`,
    )
    assert.throws(() => build(front(yaml)), message)
  }
})

check('C2: dotted component property keys are reported by full key, not their last segment', () => {
  const { imported } = build(
    front(`
colors: { tone: 'oklch(0.5 0.1 40)' }
components:
  button-primary-hover:
    icon.backgroundColor: '{colors.tone}'
    icon.padding: auto
    padding: 2px`),
  )
  assert.deepEqual(imported.components, { 'button-primary-hover': { padding: '2px' } })
  assert.deepEqual(imported.diagnostics.map(({ path }) => path).sort(), [
    'colors.tone',
    'components.button-primary-hover.icon.backgroundColor',
    'components.button-primary-hover.icon.padding',
  ])
})

check('C2: an empty font family fails at the Document path before a layer exists', () => {
  for (const [yaml, path] of [
    ['typography: { sans: { fontFamily: "Field Sans, " } }', /typography\.sans\.fontFamily: empty/],
    ['typography: { body: { fontFamily: "A,,B" } }', /typography\.body\.fontFamily: empty/],
    ['typography: { sans: { fontFamily: "A, \'\'" } }', /typography\.sans\.fontFamily: empty/],
  ] as const) {
    assert.throws(() => build(front(yaml)), path)
  }
})

check('C2: unprojected standard fields are reported while valid projections apply', () => {
  const input = front(`
colors:
  'brand palette': '#abcdef'
  primary: '#123456'
  on-primary: '#ffffff'
spacing: { base: 0.25rem, gutter: 24px }
typography:
  sans: { fontFamily: Field Sans, fontWeight: 700 }
components:
  button-primary-hover:
    typography: '{typography.sans}'
    padding: 4px
  button-primary-pressed: { opacity: '0.5' }
motion:
  fade: { duration: 100ms }
kit:
  assets: { logo: example.svg }`)
  const { imported, identity } = build(input)
  assert.deepEqual(imported.diagnostics.map(({ path }) => path).sort(), [
    'colors.brand palette',
    'components.button-primary-hover.typography',
    'components.button-primary-pressed.opacity',
    'kit',
    'motion',
    'spacing.gutter',
    'typography.sans.fontWeight',
  ])
  assert.equal(identity.modes.dark.colors.primary, '#123456')
  assert.equal(identity.tokens.spacing.unit, 0.25)
  assert.deepEqual(imported.components, { 'button-primary-hover': { padding: '4px' } })
})

check('C1: optional standard omissions keep lower Kit layers without Kit-only fields', () => {
  const minimal = build(front('description: Only a name.'))
  assert.deepEqual(minimal.imported.layer, { displayName: 'Synthetic' })
  assert.deepEqual(minimal.imported.diagnostics, [])
  assert.deepEqual(minimal.identity.modes, resolveVisualIdentity().modes)
  const partial = build(
    front('colors: { chart-2: "#335566" }\ntypography: { sans: { fontWeight: 400 } }'),
  )
  assert.equal(partial.identity.modes.light.colors['chart-2'], '#335566')
  assert.equal(partial.identity.provenance['modes.light.colors.primary'], 'neutral')
  assert.equal(partial.identity.provenance['tokens.typography.sans'], 'neutral')
})

check('C2: standard groups with Kit role names are reported, not flattened into a Kit role', () => {
  const { identity, imported } = build(
    front(`
colors:
  primary: { 60-tone: '#154455' }
  light: '#fafafa'
  chart-1: '{colors.primary.60-tone}'
spacing:
  base: { small: 0.125rem }`),
  )
  assert.equal(identity.modes.light.colors['chart-1'], '#154455')
  assert.equal(identity.modes.dark.colors['chart-1'], '#154455')
  assert.equal(identity.provenance['modes.light.colors.primary'], 'neutral')
  assert.deepEqual(imported.diagnostics.map(({ path }) => path).sort(), [
    'colors.light',
    'colors.primary.60-tone',
    'spacing.base.small',
  ])
})

check('C1/C2: organizational color groups neither claim a Kit role nor mask a shared role', () => {
  const { identity, imported } = build(
    front(`
colors:
  surface: { canvas: '#fafafa' }
  background: '{colors.surface.canvas}'
  foreground: '#20242a'
  light:
    surface: { inset: '#eeeeee' }
    chart-1: '{colors.light.surface.inset}'`),
  )
  assert.equal(identity.modes.light.colors.background, '#fafafa')
  assert.equal(identity.modes.dark.colors.background, '#fafafa')
  assert.equal(identity.provenance['modes.light.colors.background'], 'document')
  assert.equal(identity.modes.light.colors['chart-1'], '#eeeeee')
  assert.deepEqual(
    imported.diagnostics.map(({ path }) => path),
    ['colors.surface.canvas', 'colors.light.surface.inset'],
  )
})

check('C1: dotted token keys and nested tokens both resolve in style output', () => {
  const { css, identity } = build(
    front(`
colors:
  'brand.accent': '#244466'
  brand:
    default: '#558899'
  chart-1: '{colors.brand.default}'
components:
  button-primary-hover:
    backgroundColor: '{colors.brand.accent}'
    padding: 2px`),
  )
  assert.equal(identity.modes.light.colors['chart-1'], '#558899')
  assert.match(css, /\.primary-action:hover \{ background-color: #244466; padding: 2px; \}/)
})

check('C1: a value and a same-prefix group resolve by exact path, never by homonym', () => {
  const { css, identity } = build(
    front(`
colors:
  brand:
    accent: '#244466'
  'brand.accent':
    muted: '#558899'
  chart-1: '{colors.brand.accent}'
components:
  button-primary-hover:
    backgroundColor: '{colors.brand.accent.muted}'
    padding: 2px`),
  )
  assert.equal(identity.modes.light.colors['chart-1'], '#244466')
  assert.match(css, /\.primary-action:hover \{ background-color: #558899; padding: 2px; \}/)
})

check('C2: ambiguous declarations and invalid references fail before generating CSS', () => {
  const invalid = [
    ['colors: { surface: "#ffffff", background: "#000000" }', /ambiguous Kit role background/],
    ['spacing: { base: 0.5rem, unit: 1rem }', /ambiguous Kit spacing unit/],
    ['colors: { primary: "{colors.missing}" }', /Missing token colors\.missing.*colors\.primary/],
    [
      'colors: { primary: "{colors.light}", light: { ring: "#123456" } }',
      /colors\.light is a group/,
    ],
    [
      'colors: { brand: { tone: "#123456" }, chart-1: "{colors.brand}" }',
      /colors\.brand is a group/,
    ],
    [
      'colors: { primary: "{typography.sans}" }\ntypography: { sans: { fontFamily: A } }',
      /composite/,
    ],
    ['colors: { light: { primary: "oklch(0.5 0.1 40)" } }', /colors\.light\.primary: .*#rrggbb/],
    ['spacing: { base: 12px }', /spacing\.base: .*rem/],
    ['components: { a-hover: { padding: "4px 8px" } }', /a-hover\.padding: .*dimension/],
    [
      'typography: { sans: { body: { fontFamily: A } }, size: 12px }',
      /typography\.size: expected a typography token or group/,
    ],
    ['typography: { body: { fontFamily: A, size: { sm: 1 } } }', /typography\.body: mixes/],
    ['colors: { primary: "{colors.accent}", accent: "{colors.primary}" }', /reference cycle/],
    [
      'components: { action-hover: { borderColor: "{colors.missing}" } }',
      /Missing token colors\.missing.*action-hover/,
    ],
    ['colors: { primary: "{colors..other}" }', /Malformed token reference/],
    [
      'colors: { primary-light: "#123456", primary: { light: "#123456" } }',
      /flattened token conflicts/,
    ],
    [
      'colors: { "brand.accent": "#123456", brand: { accent: "#345678" } }',
      /colors\.brand\.accent: duplicate token path/,
    ],
    ['colors: { primary: "#111111", primary: "#222222" }', /invalid YAML.*unique/i],
    ['colors: { <<: { primary: "#111111" } }', /YAML merge keys/],
    ['colors: { primary: &color "#111111", accent: *color }', /YAML aliases/],
    ['name: Good\nname: Other', /invalid YAML.*unique/i],
    ['colors: [broken', /invalid YAML/],
    ['version: beta', /expected alpha/],
  ] as const
  for (const [yaml, message] of invalid) assert.throws(() => build(front(yaml)), message)
  assert.throws(
    () => build(`${front('colors: { chart-1: "#111111" }')}\n\`\`\`yaml\ncolors: {}\n\`\`\`\n`),
    /duplicate top-level key colors/,
  )
  assert.throws(() => build('---\nname: Open\n'), /Unclosed YAML front matter/)
  assert.throws(() => build('---\ncolors: { primary: "#123456" }\n---\n'), /name: required/)
  // CommonMark runs an unclosed fence to the end, so following prose becomes invalid YAML.
  assert.throws(
    () => build('## Colors\n```yaml\nname: Open\n\n## Next\nSome prose.\n'),
    /YAML block 1: invalid YAML/,
  )
  assert.throws(() => build('```yaml\nname: One\n---\nname: Two\n```\n'), /invalid YAML/)
  assert.throws(
    () => build(front('colors: { light: { muted: "#eeeeee", muted-foreground: "#dddddd" } }')),
    /light.*muted.*4\.5:1 contrast/,
  )
})

check('C2: a rejected Document leaves the source and the last valid theme untouched', () => {
  const path = new URL('./fixtures/DESIGN.md', import.meta.url)
  let theme = build(source)
  const accepted = structuredClone(theme.identity)
  const broken = source.replace("backgroundColor: '#0e3344'", "backgroundColor: '{colors.brand}'")
  assert.notEqual(broken, source)
  assert.throws(() => {
    theme = build(broken)
  }, /Missing token colors\.brand \(from components\.button-primary-hover/)
  assert.deepEqual(theme.identity, accepted)
  assert.equal(readFileSync(path, 'utf8'), source)
})

check(
  'C3: export and re-import preserve supported CSS, component states and display values',
  () => {
    const original = build(source)
    const exported = exportDesignDocument(original.identity, original.imported)
    assert.match(exported.text, /^---\nversion: alpha\nname: Glass Fern\n/)
    assert.doesNotMatch(exported.text, /\n(?:assets|provenance|context|kit):/)
    assert.ok(
      exported.diagnostics.some(({ code, path }) => code === 'export-loss' && path === 'source'),
    )
    const restored = build(exported.text)
    assert.equal(restored.css, original.css)
    assert.equal(restored.identity.displayName, original.identity.displayName)
    assert.equal(restored.imported.description, original.imported.description)
    assert.deepEqual(restored.imported.components, original.imported.components)
    assert.deepEqual(restored.identity.modes, original.identity.modes)
    assert.equal(restored.identity.provenance['modes.light.colors.muted'], 'neutral')
    assert.equal(readFileSync(new URL('./fixtures/DESIGN.md', import.meta.url), 'utf8'), source)
  },
)

check('C3: export reports Kit-only losses and does not round supported rem values', () => {
  const identity = resolveVisualIdentity({
    overrides: {
      assets: { logo: 'identity/mark.svg' },
      tokens: {
        shadows: { raised: { blur: 1 } },
        density: { scale: 1.2 },
        spacing: { unit: 1e-8 },
      },
    },
    context: 'print',
  })
  const result = exportDesignDocument(identity)
  assert.deepEqual(
    result.diagnostics.map(({ path }) => path),
    [
      'provenance',
      'context',
      'assets.logo',
      'tokens.shadows.raised',
      'tokens.density.scale',
      'colors',
    ],
  )
  assert.doesNotMatch(result.text, /identity\/mark|print|density|blur/)
  assert.equal(build(result.text).identity.tokens.spacing.unit, 1e-8)
})
