#!/usr/bin/env bun
/** Enforce package.json as the only Bun-version SSoT. No network access. */
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import {
  type Document,
  isAlias,
  isMap,
  isNode,
  isPair,
  isScalar,
  isSeq,
  LineCounter,
  type Pair,
  parseDocument,
  visit,
  type YAMLMap,
} from 'yaml'
import { createGateIssues } from './lib/gate-issues'
import { bunVersionKeyPaths } from './lib/stack-bun-keys'
import { workflowSources } from './lib/workflow-sources'

const ROOT = realpathSync(
  resolve(process.env.BUN_VERSION_ROOT ?? join(import.meta.dirname, '../..')),
)
const { report, failed } = createGateIssues('check-bun-version')

function rel(path: string): string {
  return relative(ROOT, path).split(sep).join('/') || '.'
}

function lineOf(source: string, pattern: RegExp): number {
  const index = source.search(pattern)
  return index < 0 ? 1 : source.slice(0, index).split(/\r?\n/).length
}

function packageVersion(): string | null {
  const file = 'package.json'
  const path = join(ROOT, file)
  if (!existsSync(path)) {
    report(file, 1, 'missing package.json')
    return null
  }
  const source = readFileSync(path, 'utf8')
  let packageJson: { packageManager?: unknown }
  try {
    packageJson = JSON.parse(source) as { packageManager?: unknown }
  } catch {
    report(file, 1, 'invalid JSON')
    return null
  }
  const value = packageJson.packageManager
  const line = lineOf(source, /"packageManager"\s*:/)
  if (typeof value !== 'string' || !/^bun@\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(value)) {
    report(file, line, 'packageManager must be an exact bun@<version> (for example bun@1.3.14)')
    return null
  }
  return value.slice('bun@'.length)
}

function checkStack(): void {
  const file = '.dev/stack.yml'
  const path = join(ROOT, file)
  if (!existsSync(path)) {
    report(file, 1, 'missing stack manifest')
    return
  }
  const text = readFileSync(path, 'utf8')
  const lines = new LineCounter()
  const document = parseDocument(text, { uniqueKeys: true, lineCounter: lines })
  for (const hit of bunVersionKeyPaths(document.toJS())) {
    report(
      file,
      keyLine(document, hit.at, lines),
      `bun_version is forbidden at ${hit.path}; package.json packageManager is the SSoT`,
    )
  }
}

function nodeLine(value: unknown, counter: LineCounter): number {
  if (!(isNode(value) && value.range)) return 1
  return counter.linePos(value.range[0]).line || 1
}

function pairNamed(map: YAMLMap, key: string): Pair | undefined {
  return map.items.find((item) => isScalar(item.key) && item.key.value === key)
}

function scalarText(value: unknown, doc: Document): string | undefined {
  const node = isAlias(value) ? (value.resolve(doc) ?? null) : value
  if (!isScalar(node) || node.value == null) return undefined
  if (typeof node.value !== 'string' && typeof node.value !== 'number') return undefined
  return String(node.value)
}

/** One parsed path, resolving an alias before each remaining segment. */
function nodeAt(doc: Document, at: readonly (string | number)[]): unknown {
  let node: unknown = doc.contents
  for (const segment of at) {
    if (isAlias(node)) node = node.resolve(doc)
    if (typeof segment === 'number') {
      if (!isSeq(node)) return undefined
      node = node.get(segment, true)
    } else if (isMap(node)) {
      node = pairNamed(node, segment)?.value
    } else return undefined
  }
  return isAlias(node) ? node.resolve(doc) : node
}

/** Line of the mapping key, not its value. */
function keyLine(doc: Document, at: readonly (string | number)[], counter: LineCounter): number {
  const key = at.at(-1)
  const parent = nodeAt(doc, at.slice(0, -1))
  if (typeof key !== 'string' || !isMap(parent)) return 1
  return nodeLine(pairNamed(parent, key)?.key, counter)
}

function mapField(map: YAMLMap | undefined, key: string, doc: Document): YAMLMap | undefined {
  const value = map ? pairNamed(map, key)?.value : undefined
  const node = value && isAlias(value) ? value.resolve(doc) : value
  return isMap(node) ? node : undefined
}

function noteSetup(
  owner: unknown,
  uses: Pair,
  doc: Document,
  counter: LineCounter,
  file: string,
): void {
  const inputs = mapField(isMap(owner) ? owner : undefined, 'with', doc)
  const version = inputs ? pairNamed(inputs, 'bun-version') : undefined
  const versionText = version ? scalarText(version.value, doc) : undefined
  if (versionText !== undefined && /^\d/.test(versionText)) {
    const shown = versionText.split(/\r?\n/, 1)[0] ?? versionText
    report(file, nodeLine(version?.key, counter), `numeric bun-version pin is forbidden: ${shown}`)
  }
  const versionFile = inputs ? pairNamed(inputs, 'bun-version-file') : undefined
  if (scalarText(versionFile?.value ?? null, doc) === 'package.json') return
  report(
    file,
    nodeLine(versionFile?.key ?? uses.value, counter),
    'setup-bun step must set bun-version-file: package.json',
  )
}

function isSetupUses(pair: Pair, doc: Document): boolean {
  if (!isScalar(pair.key) || pair.key.value !== 'uses') return false
  const text = scalarText(pair.value, doc)
  return text !== undefined && /^oven-sh\/setup-bun@/i.test(text.trim())
}

/** `jobs.*.steps[]` only. A `uses` key under `env` or `with` is not a step. */
function isJobStep(ancestors: readonly unknown[]): boolean {
  const steps = ancestors.at(-3)
  const jobs = ancestors.at(-7)
  return (
    isMap(ancestors.at(-1)) &&
    isSeq(ancestors.at(-2)) &&
    isPair(steps) &&
    isScalar(steps.key) &&
    steps.key.value === 'steps' &&
    isMap(ancestors.at(-4)) &&
    isPair(ancestors.at(-5)) &&
    isMap(ancestors.at(-6)) &&
    isPair(jobs) &&
    isScalar(jobs.key) &&
    jobs.key.value === 'jobs'
  )
}

function checkSetupBun(path: string): number {
  const text = readFileSync(path, 'utf8')
  const counter = new LineCounter()
  const document = parseDocument(text, { lineCounter: counter })
  const problem = document.errors[0]
  if (problem) {
    report(rel(path), 1, `YAML parse failed — cannot verify Bun setup (${problem.message})`)
    return 0
  }
  let uses = 0
  const file = rel(path)
  visit(document, {
    Pair(_key, pair, ancestors) {
      if (!(isSetupUses(pair, document) && isJobStep(ancestors))) return
      uses += 1
      noteSetup(ancestors.at(-1), pair, document, counter, file)
    },
  })
  return uses
}

function main(): void {
  const version = packageVersion()
  checkStack()
  const yaml = workflowSources(ROOT, ['.github/workflows', 'docs/kit/templates'])
  let setupCount = 0
  for (const path of yaml) setupCount += checkSetupBun(path)
  if (failed()) return
  console.log(
    `check-bun-version: OK (bun@${version}, ${setupCount} setup-bun step(s), ${yaml.length} YAML file(s))`,
  )
}

main()
