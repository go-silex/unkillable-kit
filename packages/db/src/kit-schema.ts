/**
 * Kit SQL source (ADR-0027 D9): every catalogued Kit D1 module, byte for byte, under
 * `packages/db/kit-schema/`. The catalog `config/kit/kit-schema-modules.json` names that directory
 * as its `source_root`. It is a source, never a Wrangler journal; Package tests read it here.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Absolute path of the Kit SQL source directory. */
export const kitSchemaDir: string = fileURLToPath(new URL('../kit-schema', import.meta.url).href)

/** A catalog file name: `NNNN_<name>.sql`, without a directory part. */
const SOURCE_FILE = /^[0-9]{4}_[A-Za-z0-9_.-]+\.sql$/

/** Source file names, in apply order. */
export function kitSchemaFiles(): string[] {
  return readdirSync(kitSchemaDir)
    .filter((name) => !name.startsWith('.') && name.endsWith('.sql'))
    .sort()
}

/** The SQL of one source file, named as in the catalog (`0005_better_auth.sql`). */
export function readKitSchemaSql(file: string): string {
  if (!SOURCE_FILE.test(file)) throw new Error(`not a Kit SQL source file name: ${file}`)
  return readFileSync(join(kitSchemaDir, file), 'utf8')
}
