/// <reference types="node" />
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { parseCookie, parseUniqueCookie, trimCookieOws } from './cookie'

const srcDir = dirname(fileURLToPath(import.meta.url))
const packagesDir = join(srcDir, '../..')

const HAND_ROLLED_COOKIE_PATTERNS: readonly { name: string; pattern: RegExp }[] = [
  {
    name: 'local cookie parser definition',
    pattern:
      /\b(?:function\s+(?:parseCookie|parseUniqueCookie|trimCookieName|trimCookieOws)\s*\(|(?:const|let|var)\s+(?:parseCookie|parseUniqueCookie|trimCookieName|trimCookieOws)\s*=)/,
  },
  {
    name: 'direct Cookie header split',
    pattern:
      /(?:\b(?:cookieHeader|requestCookie)\s*\??\.split\s*\(\s*['"];['"]|headers\.get\s*\(\s*['"][Cc]ookie['"]\s*\)\s*\??\.split\s*\(\s*['"];['"]|\bheader\s*\(\s*['"][Cc]ookie['"]\s*\)\s*\??\.split\s*\(\s*['"];['"]|document\.cookie\s*\.split\s*\(\s*['"];['"])/,
  },
]

function findHandRolledCookieViolations(source: string): string[] {
  return HAND_ROLLED_COOKIE_PATTERNS.filter(({ pattern }) => pattern.test(source)).map(
    ({ name }) => name,
  )
}

function walkPackageSourceFiles(dir: string, out: string[]): void {
  for (const entry of readdirSync(dir)) {
    const abs = join(dir, entry)
    if (statSync(abs).isDirectory()) {
      if (entry === 'node_modules' || entry === 'dist' || entry === 'test') continue
      walkPackageSourceFiles(abs, out)
      continue
    }
    if (!/\.(?:ts|tsx|js|mjs|cjs|mts|cts)$/.test(entry)) continue
    if (/\.(?:test|spec|test-support|fixture)\.[^.]+$/.test(entry) || entry.endsWith('.d.ts'))
      continue
    out.push(abs)
  }
}

function collectPackageSourceFiles(): string[] {
  const files: string[] = []
  for (const pkg of readdirSync(packagesDir)) {
    const pkgSrc = join(packagesDir, pkg, 'src')
    try {
      if (statSync(pkgSrc).isDirectory()) walkPackageSourceFiles(pkgSrc, files)
    } catch {
      // Skip packages without a src directory.
    }
  }
  return files
}

describe('trimCookieOws', () => {
  it('trims only HTTP SP and HTAB, preserving Unicode and other ASCII whitespace', () => {
    expect(trimCookieOws(' \t __Host-session \t ')).toBe('__Host-session')
    expect(trimCookieOws('__Host-session')).toBe('__Host-session')
    expect(trimCookieOws(' \t ')).toBe('')
    expect(trimCookieOws('')).toBe('')
    expect(trimCookieOws('a \t b')).toBe('a \t b')

    for (const prefix of ['\u00a0', '\u2000', '\u3000', '\ufeff', '\v', '\f', '\r', '\n']) {
      expect(trimCookieOws(`${prefix}__Host-session`)).toBe(`${prefix}__Host-session`)
      expect(trimCookieOws(`__Host-session${prefix}`)).toBe(`__Host-session${prefix}`)
    }
  })

  it('runs in linear time on long tab runs', () => {
    const tabs = '\t'.repeat(50_000)
    expect(trimCookieOws(tabs)).toBe('')
    expect(trimCookieOws(`${tabs}__Host-session${tabs}`)).toBe('__Host-session')
  })
})

describe('parseCookie', () => {
  it('extracts the first matching wire cookie and preserves = inside values', () => {
    expect(parseCookie('a=1; kit_session=abc; b=2', 'kit_session')).toBe('abc')
    expect(parseCookie(' \t__Host-session \t= \ttok== \t; other=1', '__Host-session')).toBe('tok==')
    expect(parseCookie('; ; \t ; a=1; b=0;', 'b')).toBe('0')
    expect(parseCookie('a=first; a=second', 'a')).toBe('first')
    expect(parseCookie('other; a=first; a=second', 'a')).toBe('first')
  })

  it('returns null for absent, empty, or malformed first occurrences', () => {
    expect(parseCookie(null, 'a')).toBeNull()
    expect(parseCookie(undefined, 'a')).toBeNull()
    expect(parseCookie('', 'a')).toBeNull()
    expect(parseCookie('a=1', '')).toBeNull()
    expect(parseCookie('b=1', 'a')).toBeNull()
    expect(parseCookie('a=', 'a')).toBeNull()
    expect(parseCookie('a= \t ', 'a')).toBeNull()
    expect(parseCookie('a', 'a')).toBeNull()
    // First occurrence wins even when empty or bare — never fall through to a shadowed value.
    expect(parseCookie('a=; a=second', 'a')).toBeNull()
    expect(parseCookie('a; a=second', 'a')).toBeNull()
  })

  it('rejects Unicode-space __Host-* spoofing and keeps planted names distinct', () => {
    for (const spoof of [
      '\u00a0__Host-session=evil',
      '\u2000__Host-session=evil',
      '\ufeff__Host-session=evil',
      '\v__Host-session=evil',
      '__Host-session\u00a0=evil',
      ' \t\u00a0__Host-session=evil',
    ]) {
      expect(parseCookie(spoof, '__Host-session'), spoof).toBeNull()
      expect(parseCookie(`${spoof}; __Host-session=real`, '__Host-session'), spoof).toBe('real')
    }
  })

  it('runs in linear time on long tab runs and semicolon-heavy headers', () => {
    const tabs = '\t'.repeat(50_000)
    expect(parseCookie(tabs, '__Host-session')).toBeNull()
    expect(parseCookie(`${tabs}__Host-session=tok`, '__Host-session')).toBe('tok')
    expect(parseCookie(`__Host-session${tabs}=tok`, '__Host-session')).toBe('tok')
    expect(parseCookie(`__Host-session=${tabs}tok`, '__Host-session')).toBe('tok')
    expect(parseCookie(`${'a;'.repeat(50_000)}__Host-session=tok`, '__Host-session')).toBe('tok')
    expect(parseCookie('a;'.repeat(50_000), '__Host-session')).toBeNull()
  })
})

describe('parseUniqueCookie', () => {
  it('returns the value only when the wire name occurs once with a non-empty value', () => {
    expect(parseUniqueCookie('__Host-app-theme=dark', '__Host-app-theme')).toBe('dark')
    expect(
      parseUniqueCookie(
        ' \t__Host-app-theme=light \t; __Host-app-locale=fr-FR',
        '__Host-app-theme',
      ),
    ).toBe('light')
    expect(parseUniqueCookie(null, '__Host-app-theme')).toBeNull()
    expect(parseUniqueCookie(undefined, '__Host-app-theme')).toBeNull()
    expect(parseUniqueCookie('', '__Host-app-theme')).toBeNull()
    expect(parseUniqueCookie('__Host-app-theme=', '__Host-app-theme')).toBeNull()
    expect(parseUniqueCookie('__Host-app-theme', '__Host-app-theme')).toBeNull()
  })

  it('rejects duplicate cookie names even when one occurrence is empty or bare', () => {
    expect(
      parseUniqueCookie('__Host-app-theme=dark; __Host-app-theme=light', '__Host-app-theme'),
    ).toBeNull()
    expect(
      parseUniqueCookie('__Host-app-theme=dark; __Host-app-theme=dark', '__Host-app-theme'),
    ).toBeNull()
    expect(
      parseUniqueCookie('__Host-app-theme; __Host-app-theme=dark', '__Host-app-theme'),
    ).toBeNull()
    expect(
      parseUniqueCookie('__Host-app-theme=dark; __Host-app-theme', '__Host-app-theme'),
    ).toBeNull()
    expect(
      parseUniqueCookie('__Host-app-theme=; __Host-app-theme=dark', '__Host-app-theme'),
    ).toBeNull()
  })

  it('rejects Unicode-space __Host-* spoofing without treating spoofed names as duplicates', () => {
    expect(parseUniqueCookie('\u00a0__Host-app-theme=dark', '__Host-app-theme')).toBeNull()
    expect(
      parseUniqueCookie(
        '__Host-app-theme=light; \u00a0__Host-app-theme=dark; \t__Host-app-locale=en',
        '__Host-app-theme',
      ),
    ).toBe('light')
  })

  it('runs in linear time on long tab runs and semicolon-heavy headers', () => {
    const tabs = '\t'.repeat(50_000)
    expect(parseUniqueCookie(tabs, '__Host-app-theme')).toBeNull()
    expect(parseUniqueCookie(`${tabs}__Host-app-theme=dark`, '__Host-app-theme')).toBe('dark')
    expect(
      parseUniqueCookie(`${'a;'.repeat(50_000)}__Host-app-theme=dark`, '__Host-app-theme'),
    ).toBe('dark')
    expect(parseUniqueCookie('a;'.repeat(50_000), '__Host-app-theme')).toBeNull()
  })
})

describe('cookie parser single source of truth', () => {
  it('keeps packages/core/src/cookie.ts dependency-free and regex-free (ADR-0033 D1)', () => {
    const source = readFileSync(join(srcDir, 'cookie.ts'), 'utf8')
    expect(source).not.toMatch(/^\s*import\s+/m)
    expect(source).not.toMatch(/\bnew\s+RegExp\b/)
    expect(source).not.toMatch(/\/[^/*\n]+\/[gimsuvy]*/)
  })

  it('flags past hand-rolled cookie parsing patterns (self-test)', () => {
    expect(
      findHandRolledCookieViolations(
        'function parseCookie(header: string | null, name: string) {}',
      ),
    ).not.toEqual([])
    expect(
      findHandRolledCookieViolations('function trimCookieOws(value: string) { return value }'),
    ).not.toEqual([])
    expect(findHandRolledCookieViolations("const parts = cookieHeader.split(';')")).not.toEqual([])
    expect(findHandRolledCookieViolations("request.headers.get('Cookie')?.split(';')")).not.toEqual(
      [],
    )
    expect(findHandRolledCookieViolations("document.cookie.split(';')")).not.toEqual([])
    // Re-exporting from @kit/core or parsing Set-Cookie attributes stays clean.
    expect(
      findHandRolledCookieViolations(
        "import { parseCookie } from '@kit/core'\nexport { parseCookie }",
      ),
    ).toEqual([])
  })

  it('forbids hand-rolled Cookie header parsers in packages/* outside packages/core/src/cookie.ts', () => {
    const canonical = join(srcDir, 'cookie.ts')
    const violations = collectPackageSourceFiles()
      .filter((file) => file !== canonical)
      .flatMap((file) => {
        const hits = findHandRolledCookieViolations(readFileSync(file, 'utf8'))
        if (hits.length === 0) return []
        const rel = relative(packagesDir, file).split(sep).join('/')
        return [`packages/${rel}: ${hits.join(', ')}`]
      })
    expect(violations).toEqual([])
  })
})
