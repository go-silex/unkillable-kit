/// <reference types="node" />
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveVisualIdentity, visualIdentityCss } from '@kit/ui/visual-identity'
import { describe, expect, it } from 'vitest'

describe('visual identity', () => {
  it('resolves a name and accent while inheriting the other roles', () => {
    const neutral = resolveVisualIdentity()
    const identity = resolveVisualIdentity({
      document: { displayName: 'North', modes: { light: { colors: { accent: '#eeeeee' } } } },
    })

    expect(identity.displayName).toBe('North')
    expect(identity.modes.light.colors.accent).toBe('#eeeeee')
    expect(identity.modes.light.colors.background).toBe(neutral.modes.light.colors.background)
    expect(identity.modes.dark.colors.accent).toBe(neutral.modes.dark.colors.accent)
    expect(identity.provenance['modes.light.colors.accent']).toBe('document')
    expect(identity.provenance['modes.light.colors.background']).toBe('neutral')
  })

  it('merges leaves by precedence, retaining siblings and restoring lower layers when removed', () => {
    const skin = {
      tokens: { spacing: { unit: 0.3 }, radii: { base: 0.4 } },
      modes: { light: { colors: { 'chart-1': '#111111', 'chart-2': '#222222' } } },
    }
    const document = {
      tokens: { spacing: { unit: 0.4 } },
      modes: { light: { colors: { 'chart-1': '#333333' } } },
    }
    const overrides = {
      tokens: { spacing: { unit: 0.5 } },
      modes: { light: { colors: { 'chart-1': '#444444' } } },
    }
    const all = resolveVisualIdentity({ skin, document, overrides })
    expect(all.tokens.spacing.unit).toBe(0.5)
    expect(all.tokens.radii.base).toBe(0.4)
    expect(all.modes.light.colors['chart-1']).toBe('#444444')
    expect(all.modes.light.colors['chart-2']).toBe('#222222')
    expect(all.provenance['tokens.spacing.unit']).toBe('overrides')
    expect(all.provenance['tokens.radii.base']).toBe('skin')
    expect(all.provenance['modes.light.colors.chart-1']).toBe('overrides')
    expect(all.provenance['modes.light.colors.chart-2']).toBe('skin')

    const withoutOverrides = resolveVisualIdentity({ skin, document })
    expect(withoutOverrides.tokens.spacing.unit).toBe(0.4)
    expect(withoutOverrides.modes.light.colors['chart-1']).toBe('#333333')
    expect(withoutOverrides.provenance['modes.light.colors.chart-1']).toBe('document')

    const withoutSkin = resolveVisualIdentity({ document })
    const neutral = resolveVisualIdentity()
    expect(withoutSkin.modes.light.colors['chart-2']).toBe(neutral.modes.light.colors['chart-2'])
    expect(withoutSkin.tokens.radii.base).toBe(neutral.tokens.radii.base)
    expect(withoutSkin.provenance['modes.light.colors.chart-2']).toBe('neutral')
    expect(withoutSkin.modes.light.colors['chart-1']).toBe('#333333')
  })

  it('applies a named context independently to both modes and leaves the default unchanged', () => {
    const document = {
      modes: {
        light: { colors: { 'chart-1': '#111111' } },
        dark: { colors: { 'chart-1': '#222222' } },
      },
      contexts: {
        campaign: {
          modes: {
            light: { colors: { 'chart-1': '#abcdef' } },
            dark: { colors: { 'chart-1': '#fedcba' } },
          },
        },
      },
    }
    const contextual = resolveVisualIdentity({ document, context: 'campaign' })
    const ordinary = resolveVisualIdentity({ document })
    expect(contextual.modes.light.colors['chart-1']).toBe('#abcdef')
    expect(contextual.modes.dark.colors['chart-1']).toBe('#fedcba')
    expect(contextual.provenance['modes.dark.colors.chart-1']).toBe('document')
    expect(ordinary.modes.light.colors['chart-1']).toBe('#111111')
    expect(ordinary.modes.dark.colors['chart-1']).toBe('#222222')
  })

  it('inherits values when optional document properties are undefined', () => {
    const supplied: { logo?: string } = {}
    const identity = resolveVisualIdentity({
      skin: {
        assets: { logo: '/brand/logo.svg' },
        tokens: { spacing: { unit: 0.3 } },
        modes: { light: { colors: { 'chart-1': '#123456' } } },
      },
      document: {
        assets: { logo: supplied.logo },
        tokens: { spacing: undefined },
        modes: { light: { colors: { 'chart-1': undefined } } },
      },
    })

    expect(identity.assets.logo).toBe('/brand/logo.svg')
    expect(identity.provenance['assets.logo']).toBe('skin')
    expect(identity.tokens.spacing.unit).toBe(0.3)
    expect(identity.provenance['tokens.spacing.unit']).toBe('skin')
    expect(identity.modes.light.colors['chart-1']).toBe('#123456')
    expect(identity.provenance['modes.light.colors.chart-1']).toBe('skin')
  })

  it('resolves optional local assets and independent style scaffolding', () => {
    const identity = resolveVisualIdentity({
      document: {
        assets: { logo: '/brand/logo.svg', icon: './brand/icon.svg' },
        tokens: {
          typography: { sans: ['Inter', 'sans-serif'] },
          spacing: { unit: 0.25 },
          radii: { base: 0.75 },
          shadows: { raised: { x: 0, y: 0.25, blur: 0.5, color: '#000000' } },
          density: { scale: 0.9 },
        },
      },
    })
    expect(identity.assets).toMatchObject({ logo: '/brand/logo.svg', icon: './brand/icon.svg' })
    expect(identity.tokens.typography.sans).toEqual(['Inter', 'sans-serif'])
    expect(identity.tokens.spacing.unit).toBe(0.25)
    expect(identity.tokens.radii.base).toBe(0.75)
    expect(identity.tokens.shadows.raised).toMatchObject({
      x: 0,
      y: 0.25,
      blur: 0.5,
      color: '#000000',
    })
    expect(identity.tokens.density.scale).toBe(0.9)
    expect(identity.provenance['assets.logo']).toBe('document')
  })

  it.each([
    [
      'CSS injection',
      { modes: { light: { colors: { 'chart-1': '#fff; color: red' } } } },
      /chart-1/i,
    ],
    ['remote asset', { assets: { logo: 'https://example.com/logo.svg' } }, /logo/i],
    ['asset traversal', { assets: { logo: '../logo.svg' } }, /logo/i],
    ['invalid hex length', { modes: { light: { colors: { 'chart-1': '#abcde' } } } }, /chart-1/i],
    ['negative radius', { tokens: { radii: { base: -1 } } }, /base|radii/i],
    ['non-finite spacing', { tokens: { spacing: { unit: Infinity } } }, /unit|spacing/i],
  ])('rejects %s with a path and source', (_name, document, path) => {
    expect(() => resolveVisualIdentity({ document })).toThrow(path)
    expect(() => resolveVisualIdentity({ document })).toThrow(/document/i)
  })

  it('rejects malformed values even when a higher layer would overwrite them', () => {
    expect(() =>
      resolveVisualIdentity({
        skin: { modes: { light: { colors: { 'chart-1': '#abcde' } } } },
        overrides: { modes: { light: { colors: { 'chart-1': '#123456' } } } },
      }),
    ).toThrow(/skin/i)
  })

  it('accepts and rejects adjacent WCAG contrast cases without changing explicit colors', () => {
    const passing = resolveVisualIdentity({
      document: { modes: { light: { colors: { background: '#ffffff', foreground: '#767676' } } } },
    })
    expect(passing.modes.light.colors.foreground).toBe('#767676')
    expect(passing.modes.light.colors.background).toBe('#ffffff')
    expect(() =>
      resolveVisualIdentity({
        document: {
          modes: { light: { colors: { background: '#ffffff', foreground: '#777777' } } },
        },
      }),
    ).toThrow(/light/i)
    try {
      resolveVisualIdentity({
        document: {
          modes: { light: { colors: { background: '#ffffff', foreground: '#777777' } } },
        },
      })
      expect.fail('Expected a contrast diagnostic')
    } catch (error) {
      expect(String(error)).toMatch(/background/i)
      expect(String(error)).toMatch(/foreground/i)
      expect(String(error)).toMatch(/document/i)
      expect(String(error)).toMatch(/contrast|4\.5/i)
      expect(String(error)).toMatch(/adjust|choose|change|increase|use|replace/i)
    }
  })

  it('checks merged dark pairs and identifies the sources of conflicting leaves', () => {
    const skin = { modes: { dark: { colors: { background: '#ffffff' } } } }
    const document = { modes: { dark: { colors: { foreground: '#777777' } } } }
    try {
      resolveVisualIdentity({ skin, document })
      expect.fail('Expected a contrast diagnostic')
    } catch (error) {
      expect(String(error)).toMatch(/dark/i)
      expect(String(error)).toMatch(/background/i)
      expect(String(error)).toMatch(/foreground/i)
      expect(String(error)).toMatch(/skin/i)
      expect(String(error)).toMatch(/document/i)
    }
  })

  it('preserves the neutral legacy muted pair but checks an explicitly supplied leaf', () => {
    const neutral = resolveVisualIdentity()
    expect(neutral.provenance['modes.light.colors.muted']).toBe('neutral')
    expect(neutral.provenance['modes.light.colors.muted-foreground']).toBe('neutral')
    expect(() =>
      resolveVisualIdentity({
        document: { modes: { light: { colors: { muted: neutral.modes.light.colors.muted } } } },
      }),
    ).toThrow(/muted/i)
  })

  it('keeps the deployable neutral CSS synchronized with the resolver', () => {
    const artifact = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), '../styles/neutral.generated.css'),
      'utf8',
    )
    expect(artifact).toBe(
      `/* Generated by identity:generate. Do not edit. */\n${visualIdentityCss()}`,
    )
  })

  it('produces deterministic standalone JSON and CSS for the same input', () => {
    const input = {
      document: {
        displayName: 'North',
        modes: {
          light: { colors: { 'chart-1': '#123456' } },
          dark: { colors: { 'chart-1': '#abcdef' } },
        },
      },
    }
    const first = resolveVisualIdentity(input)
    const second = resolveVisualIdentity(input)
    expect(JSON.stringify(first)).toBe(JSON.stringify(second))
    const css = visualIdentityCss(first)
    expect(css).toBe(visualIdentityCss(second))
    expect(css).toContain('--chart-1: #123456')
    expect(css).toContain('--chart-1: #abcdef')
    expect(visualIdentityCss()).toBe(visualIdentityCss(resolveVisualIdentity()))
  })
})
