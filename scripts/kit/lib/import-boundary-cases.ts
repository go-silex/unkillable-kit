// An interpolated specifier, spelled so this file holds no template placeholder in a string.
const interpolated = '`@kit/$' + '{name}`'

/**
 * Sources of one R1 scan. The first line holds an unclosed block-comment opener in a template, so
 * every edge after it must still be read; interpolated names and quoted prose are not edges.
 */
export const specifierSources: Record<string, string[]> = {
  'packages/core/src/specifiers.ts': [
    'const note = `/* not a comment`',
    "const name = 'example-api'",
    `import(${interpolated})`,
    "import('@kit/example-api')",
    `const quoted = "import { api } from '@kit/example-api'"`,
    "const templated = `require('@kit/example-api')`",
    "export type Mod = typeof import('@kit/example-api')",
    'import(`@kit/example-api`)',
    'require(`@kit/example-api`)',
    `require(${interpolated})`,
    "const typed = `typeof import('@kit/example-api')`",
  ],
  'packages/core/src/specifiers.cts': [
    "module.require('@kit/example-api')",
    'module.require(`@kit/example-api`)',
    "const name = 'example-api'",
    `module.require(${interpolated})`,
    `const prose = "module.require('@kit/example-api')"`,
  ],
}

/** Every R1 finding of `specifierSources`, sorted. */
export const specifierEdges = [
  'specifiers.cts:1',
  'specifiers.cts:2',
  'specifiers.ts:4',
  'specifiers.ts:7',
  'specifiers.ts:8',
  'specifiers.ts:9',
].map((location) => `R1 packages/core/src/${location} → @kit/example-api`)
