import { constants, copyFileSync, mkdirSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

export const rootOutput = 'root-receipts'
export const toolingOutput = 'tooling-receipts'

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
export function stageOuterProofReceipts(downloads: string, staging: string) {
  for (const artifact of readdirSync(downloads, { withFileTypes: true })) {
    if (!(artifact.isDirectory() && artifact.name.startsWith('outer-proof-'))) {
      throw new Error(`unexpected outer proof artifact: ${artifact.name}`)
    }
    stageArtifact(join(downloads, artifact.name), staging)
  }
}
