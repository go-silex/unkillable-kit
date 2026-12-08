import { join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '../..')

export function coverageCommand(
  dir: string,
  ownsProduct: (workspace: string) => boolean,
  part?: string,
  blob?: string,
  weights?: Record<string, number>,
): string[] {
  const command = ['bunx', 'vitest', 'run', '--coverage']
  if (part) {
    if (!blob) throw new Error('missing blob path')
    const runner = weights
      ? [
          'node',
          join(ROOT, 'scripts/kit/root-gate-coverage-weighted.ts'),
          ownsProduct(dir)
            ? 'config/product/coverage-file-weights.json'
            : 'config/kit/coverage-file-weights.json',
          dir,
          '--coverage',
        ]
      : command
    return [
      ...runner,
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
  if (ownsProduct(dir)) return ['node', join(ROOT, 'scripts/kit/root-gate-coverage-floors.ts'), dir]
  return command
}
