import { AppError } from '@kit/core'
import type { NotificationRow } from '@kit/notifications/repos'
import { notificationDispatch } from '../../lib/notifications-dogfood'
import type { NotificationLocale } from '../../messages'

export function renderInboxRow(row: NotificationRow, locale: NotificationLocale) {
  try {
    const dispatch = notificationDispatch(row.type)
    const content = dispatch.inApp({
      orgId: row.orgId,
      source: row.source,
      params: row.params,
      locale,
      href: dispatch.sourcePath(row.source),
    })
    return {
      id: row.id,
      type: row.type,
      source: row.source,
      content,
      createdAt: row.createdAt,
      readAt: row.readAt,
      resolvedAt: row.resolvedAt,
    }
  } catch {
    throw AppError.internal()
  }
}
