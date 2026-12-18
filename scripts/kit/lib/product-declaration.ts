const PRODUCT_CONFIG = 'config/product/deploy-gate.json'
const INHERITANCE_MARKER = 'config/product/inheritance.json'
const PRODUCT_WORKFLOW_PATH = /^\.github\/workflows\/product-[\w.-]+\.ya?ml$/

type DeclarationFinding = { finding: string; refusal: string }

type Declaration = { product: string[]; findings: DeclarationFinding[] }

function refusal(text: string, finding: string = text): DeclarationFinding {
  return { finding, refusal: text }
}

function missingDeclaration(productMode: boolean): Declaration {
  if (!productMode) return { product: [], findings: [] }
  return {
    product: [],
    findings: [
      refusal(
        `product mode needs ${PRODUCT_CONFIG} on the deploy branch ({"workflows": [...]}, [] if the product has no CI of its own)`,
      ),
    ],
  }
}

function parseConfig(text: string): { config: unknown } | { error: string } {
  try {
    return { config: JSON.parse(text) }
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) }
  }
}

function declaredWorkflows(config: unknown): unknown {
  if (config && typeof config === 'object' && 'workflows' in config) return config.workflows
}

function displayEntry(entry: unknown): string | undefined {
  if (typeof entry === 'string') return entry
  if (Array.isArray(entry)) return '[array]'
  if (entry !== null && typeof entry === 'object') return '[object]'
  return JSON.stringify(entry)
}

function parseWorkflows(workflows: unknown[]): Declaration {
  const product: string[] = []
  const findings: DeclarationFinding[] = []
  for (const entry of workflows) {
    if (typeof entry === 'string' && PRODUCT_WORKFLOW_PATH.test(entry)) {
      if (!product.includes(entry)) product.push(entry)
      continue
    }
    const shown = displayEntry(entry)
    const bad = `'${shown}' is not a .github/workflows/product-*.yml path`
    findings.push(refusal(`${PRODUCT_CONFIG}: ${bad}`, bad))
  }
  return { product, findings }
}

/** Parses one Product declaration without reading the filesystem. */
function parseDeclaration(
  text: string | null,
  productMode: boolean,
): { product: string[]; findings: Array<{ finding: string; refusal: string }> } {
  if (text === null) return missingDeclaration(productMode)

  const parsed = parseConfig(text)
  if ('error' in parsed) {
    return {
      product: [],
      findings: [refusal(`${PRODUCT_CONFIG} is not valid JSON: ${parsed.error}`)],
    }
  }
  const workflows = declaredWorkflows(parsed.config)
  if (!Array.isArray(workflows)) {
    return {
      product: [],
      findings: [refusal(`${PRODUCT_CONFIG} needs "workflows": an array of workflow paths`)],
    }
  }
  return parseWorkflows(workflows)
}

type Side = { inheritance: boolean; gate: string | null }
type ReadFiles = (ref: string, paths: string[]) => Promise<Array<string | null>>

async function readSide(readFiles: ReadFiles, ref: string): Promise<Side> {
  const [inheritance, gate] = await readFiles(ref, [INHERITANCE_MARKER, PRODUCT_CONFIG])
  return { inheritance: inheritance !== null, gate }
}

async function readLandingDeclarations(readFiles: ReadFiles, baseSha: string, headSha: string) {
  const [base, head] = await Promise.all([
    readSide(readFiles, baseSha),
    readSide(readFiles, headSha),
  ])
  const productMode =
    base.inheritance || head.inheritance || base.gate !== null || head.gate !== null
  if (!productMode) return { paths: [], problems: [] }
  const paths: string[] = []
  const problems: string[] = []
  const sides: Array<['base' | 'head', Side]> = [
    ['base', base],
    ['head', head],
  ]
  for (const [name, side] of sides) {
    if (name === 'base' && side.gate === null) continue
    const parsed = parseDeclaration(side.gate, true)
    for (const finding of parsed.findings) problems.push(`${name}: ${finding.refusal}`)
    for (const path of parsed.product) if (!paths.includes(path)) paths.push(path)
  }
  return { paths, problems }
}

export { INHERITANCE_MARKER, PRODUCT_CONFIG, parseDeclaration, readLandingDeclarations }
