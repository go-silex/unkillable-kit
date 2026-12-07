import { AppError, decodeListCursor, isRepresentableEpochMs } from '@kit/core'

export function parseCreatedAtIdKeyset(cursor: string): { createdAt: number; id: string } {
  const decoded = decodeListCursor(cursor)
  const keys = Object.keys(decoded)
  if (keys.length !== 2 || !keys.includes('createdAt') || !keys.includes('id')) {
    throw AppError.validation('Invalid cursor')
  }
  const createdAt = decoded.createdAt
  const id = decoded.id
  if (typeof createdAt !== 'number' || !isRepresentableEpochMs(createdAt)) {
    throw AppError.validation('Invalid cursor')
  }
  if (typeof id !== 'string' || id.length === 0) {
    throw AppError.validation('Invalid cursor')
  }
  return { createdAt, id }
}
