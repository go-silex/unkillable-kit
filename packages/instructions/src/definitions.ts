import { isRouteSegment } from '@kit/infer'
import * as z from 'zod'
import { isInstructionContent } from './content'
import { InstructionsError } from './errors'

/** One Automation the App declares in server code (ADR-0032 D2). */
export type InstructionAutomationDefinition = {
  /** 1 to 64 characters of `[a-z0-9._-]`, starting with a letter; unique in the set. */
  readonly key: string
  /** The ADR-0029 Profile and the server ceiling the Automation runs with. */
  readonly inference: {
    readonly profile: string
    readonly attempts: number
    readonly outputTokens: number
    readonly totalTokens: number
  }
  /** The Product default: an explicit version and its content. */
  readonly default: {
    /** 1 to 64 characters of `[A-Za-z0-9._-]`. */
    readonly version: string
    readonly content: string
  }
}

declare const automationsBrand: unique symbol

/** A set validated by `defineInstructionAutomations`; operations accept no other. */
export type InstructionAutomations = {
  readonly [automationsBrand]: true
  readonly automations: readonly InstructionAutomationDefinition[]
}

const AUTOMATION_KEY = /^[a-z][a-z0-9._-]{0,63}$/
const DEFAULT_VERSION = /^[A-Za-z0-9._-]{1,64}$/
const positive = z.number().int().positive().max(Number.MAX_SAFE_INTEGER)
const definitionSchema = z
  .strictObject({
    key: z.string().regex(AUTOMATION_KEY),
    inference: z
      .strictObject({
        profile: z.string().refine(isRouteSegment),
        attempts: positive,
        outputTokens: positive,
        totalTokens: positive,
      })
      .readonly(),
    default: z
      .strictObject({
        version: z.string().regex(DEFAULT_VERSION),
        content: z.string().refine(isInstructionContent),
      })
      .readonly(),
  })
  .readonly()
const setSchema = z
  .array(definitionSchema)
  .refine((items) => new Set(items.map((item) => item.key)).size === items.length)
  .readonly()

const built = new WeakMap<object, ReadonlyMap<string, InstructionAutomationDefinition>>()

/** Validates and freezes the App's Automations once; throws `DEFINITION_INVALID`. */
export function defineInstructionAutomations(
  definitions: readonly InstructionAutomationDefinition[],
): InstructionAutomations {
  const parsed = setSchema.safeParse(definitions)
  if (!parsed.success) throw new InstructionsError('DEFINITION_INVALID')
  const set = Object.freeze({ automations: parsed.data })
  built.set(set, new Map(parsed.data.map((item) => [item.key, item])))
  return set as unknown as InstructionAutomations
}

/** The declared Automation; `DEFINITION_INVALID` for a set not built here, else `AUTOMATION_UNKNOWN`. */
export function declaredAutomation(
  definitions: InstructionAutomations,
  key: string,
): InstructionAutomationDefinition {
  const byKey = built.get(definitions)
  if (!byKey) throw new InstructionsError('DEFINITION_INVALID')
  const automation = byKey.get(key)
  if (!automation) throw new InstructionsError('AUTOMATION_UNKNOWN')
  return automation
}

/** Automation key shape, also checked where no definitions are taken. */
export function isAutomationKey(value: unknown): value is string {
  return typeof value === 'string' && AUTOMATION_KEY.test(value)
}
