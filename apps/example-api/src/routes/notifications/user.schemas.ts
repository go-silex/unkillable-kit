import * as z from 'zod'
import { rowIdSchema } from './shared.schemas'

export const userRuleParamsSchema = z.strictObject({ ruleId: rowIdSchema })
