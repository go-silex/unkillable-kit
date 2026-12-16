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
  return `---\n${yaml}\n---\n`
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
    '## Layout\n\n  ```yaml\n  spacing: { unit: 0.5rem }\n  ```\n',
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

check('C2: unsupported mappings identify the omitted Document fields', () => {
  const input = front(`
colors:
  'brand palette': '#abcdef'
  primary: '#123456'
  on-primary: '#ffffff'
  light:
    primary: 'oklch(0.5 0.1 40)'
spacing: { base: 12px }
typography:
  sans: { fontFamily: Field Sans, fontWeight: 700 }
components:
  button-primary-hover:
    typography: '{typography.sans}'
    padding: '4px 8px'
  button-primary-pressed: { opacity: '0.5' }
motion:
  fade: { duration: 100ms }
kit:
  assets: { logo: example.svg }`)
  const { imported, identity } = build(input)
  assert.deepEqual(imported.diagnostics.map(({ path }) => path).sort(), [
    'colors.brand palette',
    'colors.light.primary',
    'components.button-primary-hover.padding',
    'components.button-primary-hover.typography',
    'components.button-primary-pressed.opacity',
    'kit',
    'motion',
    'spacing.base',
    'typography.sans.fontWeight',
  ])
  assert.equal(identity.provenance['modes.light.colors.primary'], 'neutral')
  assert.equal(identity.modes.dark.colors.primary, '#123456')
  assert.equal(identity.provenance['tokens.spacing.unit'], 'neutral')
  assert.deepEqual(imported.components, {})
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
    'colors.primary',
    'spacing.base',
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
    ['colors.surface', 'colors.light.surface'],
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

check('C2: ambiguous declarations and invalid references fail before generating CSS', () => {
  const invalid = [
    ['colors: { surface: "#ffffff", background: "#000000" }', /ambiguous Kit role background/],
    ['spacing: { base: 0.5rem, unit: 1rem }', /ambiguous Kit spacing unit/],
    ['colors: { primary: "{colors.missing}" }', /Missing token colors\.missing.*colors\.primary/],
    [
      'colors: { primary: "{colors.light}", light: { ring: "#123456" } }',
      /colors\.light is a group/,
    ],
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
      /flattened token conflicts/,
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
  assert.throws(() => build('## Colors\n```yaml\ncolors: {}\n'), /Unclosed YAML block/)
  assert.throws(() => build('```yaml\nname: One\n---\nname: Two\n```\n'), /invalid YAML/)
  assert.throws(
    () => build(front('colors: { light: { muted: "#eeeeee", muted-foreground: "#dddddd" } }')),
    /light.*muted.*4\.5:1 contrast/,
  )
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
