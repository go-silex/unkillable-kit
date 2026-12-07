import { decodeListCursor } from '@kit/core'
import { and, eq, lt, or, type SQL } from 'drizzle-orm'
import * as z from 'zod'
import { epochMsSchema, listQuerySchema, parseRepositoryInput, rowIdSchema } from './validation'

const cursorSchema = z.strictObject({ createdAt: epochMsSchema, id: rowIdSchema })
const cursorKeysSchema = z.array(z.enum(['createdAt', 'id'])).length(2)

type Cursor = z.infer<typeof cursorSchema>

export function inboxCursor(cursor: string): Cursor {
  const decoded = decodeListCursor(cursor)
  parseRepositoryInput(cursorKeysSchema, Object.keys(decoded))
  return parseRepositoryInput(cursorSchema, decoded)
}

export function pageInput(input: unknown) {
  const query = parseRepositoryInput(listQuerySchema, input)
  const cursor =
    query.cursor === undefined
      ? undefined
      : parseRepositoryInput(cursorSchema, decodeListCursor(query.cursor))
  return { limit: query.limit ?? 50, cursor }
}

export function before(createdAt: SQL<number>, id: SQL<string>, cursor: Cursor | null | undefined) {
  return cursor
    ? or(lt(createdAt, cursor.createdAt), and(eq(createdAt, cursor.createdAt), lt(id, cursor.id)))
    : undefined
}
