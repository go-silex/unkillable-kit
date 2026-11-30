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

export { INHERITANCE_MARKER, PRODUCT_CONFIG, parseDeclaration }
