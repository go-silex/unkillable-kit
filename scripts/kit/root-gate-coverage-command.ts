import { join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '../..')

function partRunner(
  dir: string,
  ownsProduct: (workspace: string) => boolean,
  weights: Record<string, number> | undefined,
  sharedSeed: number | undefined,
): string[] {
  if (!weights && sharedSeed === undefined) return ['bunx', 'vitest', 'run', '--coverage']
  const owner = ownsProduct(dir) ? 'product' : 'kit'
  const file = weights ? `config/${owner}/coverage-file-weights.json` : '-'
  return ['node', join(ROOT, 'scripts/kit/root-gate-coverage-weighted.ts'), file, dir, '--coverage']
}

export function coverageCommand(
  dir: string,
  ownsProduct: (workspace: string) => boolean,
  part?: string,
  blob?: string,
  weights?: Record<string, number>,
  sharedSeed?: number,
): string[] {
  const command = ['bunx', 'vitest', 'run', '--coverage']
  if (part) {
    if (!blob) throw new Error('missing blob path')
    return [
      ...partRunner(dir, ownsProduct, weights, sharedSeed),
      ...(sharedSeed === undefined ? [] : [`--kit-shared-seed=${sharedSeed}`]),
      `--shard=${part}`,
      '--reporter=default',
      '--reporter=blob',
      `--outputFile.blob=${blob}`,
      '--coverage.thresholds.lines=0',
      '--coverage.thresholds.functions=0',
      '--coverage.thresholds.branches=0',
      '--coverage.thresholds.statements=0',
    ]
  }
  if (ownsProduct(dir))
    return [
      'node',
      join(ROOT, 'scripts/kit/root-gate-coverage-floors.ts'),
      dir,
      ...(sharedSeed === undefined ? [] : [`--kit-shared-seed=${sharedSeed}`]),
    ]
  return command
}
