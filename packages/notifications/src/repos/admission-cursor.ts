import { AppError, decodeListCursor, encodeListCursor } from '@kit/core'
import type * as z from 'zod'
import { keysetSchema } from './admission-validation'
import { parseRepositoryInput } from './validation'

export type AdmissionKeyset = z.infer<typeof keysetSchema>

export function parseAdmissionCursor(cursor: string, now: number): AdmissionKeyset {
  const keyset = parseRepositoryInput(keysetSchema, decodeListCursor(cursor))
  if (keyset.asOf !== now) throw AppError.validation('Invalid notifications input')
  return keyset
}

export function encodeAdmissionCursor(keyset: AdmissionKeyset): string {
  return encodeListCursor(keyset)
}
