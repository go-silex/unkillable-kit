import type { IdentityValue } from './values.ts'

/** keep: record the value, leave the source. adopt: follow the identity. local: stay outside it. */
export type Choice = 'keep' | 'adopt' | 'local'

/** One place in the App that carries identity, or a value that the identity cannot govern. */
export type Item = {
  id: string
  path: string
  line: number
  source: string
  /** Typed properties this place supplies; empty for a value outside the identity. */
  properties: readonly string[]
  /** The exact typed form; absent when there is none. */
  value?: IdentityValue
  /** A copied Kit default: nothing to record while no target replaces it. */
  neutral?: boolean
  choices: readonly Choice[]
  /** Why the owner has to choose even when nothing conflicts. */
  reason?: string
  /** The custom property this place declares for the page, or in a cascade layer. */
  token?: string
  /** How to hand the place over to the identity. */
  adopt?: {
    start: number
    end: number
    with: 'nothing' | 'name' | 'text' | 'asset' | `--${string}`
  }
}

/** A stylesheet that the page or one of its modules loads directly. */
export type StyleEntry = { from: string; name: string }

export type Inventory = {
  items: Item[]
  notices: string[]
  /** What the page loads, in order, for the preview. */
  styles: StyleEntry[]
  /** Where the identity import goes: after `@kit/ui`, before every App declaration. */
  anchor?: { path: string; offset: number }
}
