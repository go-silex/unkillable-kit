import { expect, it } from 'vitest'
import { ErrorCode } from './index'

it('preserves the unauthorized and validation wire codes', () => {
  expect(ErrorCode.UNAUTHORIZED).toBe('UNAUTHORIZED')
  expect(ErrorCode.VALIDATION_ERROR).toBe('VALIDATION_ERROR')
})
