import { describe, expect, it } from 'vitest'
import { approvalDecisionBodySchema } from './flows-body-schemas'

describe('approval decision body', () => {
  it.each([{ decision: 'yes' }, { decision: 'approved', extra: true }, {}])(
    'rejects invalid input %j',
    (body) => {
      expect(approvalDecisionBodySchema.safeParse(body).success).toBe(false)
    },
  )
})
