import { rmSync } from 'node:fs'
import { commandInert } from './workflow-log.ts'

export function cleanupOuterProof(temp: string) {
  try {
    rmSync(temp, { recursive: true, force: true })
  } catch (error) {
    console.error(
      `outer-proof: ${commandInert(error instanceof Error ? error.message : String(error))}`,
    )
    process.exitCode = 1
  }
}
