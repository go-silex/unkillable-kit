import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const STACK_DOC = 'docs/kit/standards/stack.md'
const STATUSES = ['livré', 'cible', 'option produit', 'fermé'] as const
const ESCAPED_PIPE = '\uE000'

function splitRow(line: string): string[] {
  const cells = line
    .replaceAll('\\|', ESCAPED_PIPE)
    .split('|')
    .map((cell) => cell.replaceAll(ESCAPED_PIPE, '|').trim())
  return cells.slice(1, cells.at(-1) === '' ? -1 : undefined)
}

function checkRow(
  line: string,
  cells: string[],
  statusCol: number,
  report: (message: string) => void,
): void {
  const label = (cells[0] ?? '').replaceAll('*', '').trim() || line.slice(0, 40)
  const status = (cells[statusCol] ?? '').replaceAll('*', '').trim()
  if (!(STATUSES as readonly string[]).includes(status)) {
    report(`${STACK_DOC} row "${label}": status "${status}" must be one of ${STATUSES.join(' | ')}`)
  }
}

export function checkStackDocStatus(root: string, report: (message: string) => void): void {
  const path = join(root, STACK_DOC)
  if (!existsSync(path)) {
    report(`missing ${STACK_DOC}`)
    return
  }
  let statusTables = 0
  let statusCol = -1
  let row = 0
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line.startsWith('|')) {
      row = 0
      continue
    }
    const cells = splitRow(line)
    if (row === 0) {
      statusCol = cells.findIndex((cell) => cell.toLowerCase() === 'statut')
      if (statusCol >= 0) statusTables += 1
    } else if (row >= 2 && statusCol >= 0) {
      checkRow(line, cells, statusCol, report)
    }
    row += 1
  }
  if (statusTables === 0) report(`${STACK_DOC}: no table with a Statut column`)
}
