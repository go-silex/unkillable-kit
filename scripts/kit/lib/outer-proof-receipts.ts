import { constants, copyFileSync, mkdirSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { toolingShardCount } from './tooling-shards.ts'

export const rootOutput = 'root-receipts'
export const toolingOutput = 'tooling-receipts'
const proofToolingJobCount = 2
export const outerProofShards: readonly string[] = [
  'core',
  'parts',
  ...Array.from({ length: proofToolingJobCount }, (_, index) => `tooling-${index + 1}`),
]

/** Pack the Product plan onto fewer proof VMs without changing its shard receipts or join. */
export function outerProofToolingMembers(shard: string): number[] {
  const index = outerProofShards.indexOf(shard) - 2
  if (index < 0) throw new Error(`invalid outer proof Tooling shard: ${shard}`)
  return Array.from({ length: toolingShardCount('product') }, (_, index) => index + 1).filter(
    (_, offset) => offset % proofToolingJobCount === index,
  )
}

function stageFiles(source: string, target: string) {
  for (const receipt of readdirSync(source, { withFileTypes: true })) {
    if (!(receipt.isFile() && receipt.name.endsWith('.json'))) {
      throw new Error(`unexpected outer proof receipt: ${receipt.name}`)
    }
    copyFileSync(join(source, receipt.name), join(target, receipt.name), constants.COPYFILE_EXCL)
  }
}

function stageTooling(source: string, staging: string) {
  for (const shard of readdirSync(source, { withFileTypes: true })) {
    if (!(shard.isDirectory() && shard.name.startsWith('tooling-'))) {
      throw new Error(`unexpected outer proof tooling shard: ${shard.name}`)
    }
    const target = join(staging, shard.name)
    mkdirSync(target)
    stageFiles(join(source, shard.name), target)
  }
}

function stageArtifact(path: string, staging: string) {
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    const folder = join(path, entry.name)
    if (entry.isDirectory() && entry.name === rootOutput) {
      stageFiles(folder, join(staging, rootOutput))
    } else if (entry.isDirectory() && entry.name === toolingOutput) {
      stageTooling(folder, join(staging, toolingOutput))
    } else {
      throw new Error(`unexpected outer proof artifact entry: ${entry.name}`)
    }
  }
}

/** Keep downloads isolated so a duplicate receipt cannot replace another shard's evidence. */
export function stageOuterProofReceipts(downloads: string, staging: string, run: string) {
  const expected = new Set(outerProofShards.map((shard) => `outer-proof-${run}-${shard}`))
  const artifacts = readdirSync(downloads, { withFileTypes: true })
  for (const artifact of artifacts) {
    if (!(artifact.isDirectory() && expected.delete(artifact.name))) {
      throw new Error(`unexpected outer proof artifact: ${artifact.name}`)
    }
  }
  if (expected.size > 0)
    throw new Error(`missing outer proof artifacts: ${[...expected].join(', ')}`)
  for (const artifact of artifacts) {
    stageArtifact(join(downloads, artifact.name), staging)
  }
}
