import { encodeListCursor, MAX_REPRESENTABLE_EPOCH_MS, MIN_REPRESENTABLE_EPOCH_MS } from '@kit/core'
import { describe, expect, it } from 'vitest'
import { parseCreatedAtIdKeyset } from './list-cursor'

describe('created-at keyset cursor', () => {
  it.each([
    1e300,
    -1e300,
    1_754_000_000_123.5,
    MIN_REPRESENTABLE_EPOCH_MS - 1,
    MAX_REPRESENTABLE_EPOCH_MS + 1,
  ])('rejects invalid createdAt %s', (createdAt) => {
    expect(() => parseCreatedAtIdKeyset(encodeListCursor({ createdAt, id: 'abc' }))).toThrow(
      'Invalid cursor',
    )
  })

  it.each([MIN_REPRESENTABLE_EPOCH_MS, MAX_REPRESENTABLE_EPOCH_MS])(
    'accepts representable boundary %s',
    (createdAt) => {
      expect(parseCreatedAtIdKeyset(encodeListCursor({ createdAt, id: 'boundary-user' }))).toEqual({
        createdAt,
        id: 'boundary-user',
      })
    },
  )
})
