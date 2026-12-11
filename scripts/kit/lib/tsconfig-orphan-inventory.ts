/** git pathspecs for the file kinds a TS project can own. */
export const TS_PATHSPECS = ['*.ts', '*.tsx', '*.mts', '*.cts']

/** Files under a workspace `src/` are owned by that workspace's project. */
export const WORKSPACE_SRC = /^((?:apps|packages)\/[^/]+)\/src\//

export const ROOT_PROJECT_REL = 'tsconfig.json'

/** Workspace roots, as git pathspecs plus the exact shape they must have. */
export const WORKSPACE_MANIFEST_PATHSPECS = ['apps/*/package.json', 'packages/*/package.json']
export const WORKSPACE_MANIFEST = /^(?:apps|packages)\/[^/]+\/package\.json$/
export const WORKSPACE_TSCONFIG_PATHSPECS = ['apps/*/tsconfig*.json', 'packages/*/tsconfig*.json']
export const WORKSPACE_TSCONFIG = /^(?:apps|packages)\/[^/]+\/tsconfig[^/]*\.json$/

/**
 * A `tsconfig*.json` is a runnable PROJECT once it declares its own inputs.
 * Declaring none makes it a base meant for `extends` only — `tsc -p` on it
 * would sweep every file under its directory, which is never what a base is
 * for (`packages/config/tsconfig.base.json`). Structural on purpose: renaming
 * that base changes nothing here, and the day a base grows an `include` it
 * becomes executable and starts being audited.
 */
export const PROJECT_INPUT_KEYS = ['files', 'include', 'references']
