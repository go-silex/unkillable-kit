import {
  defineNotificationRegistry,
  defineNotificationType,
  type EmailContent,
  type InboxContent,
  type NotificationDefinition,
  parseNotificationParams,
  type RegistryEntry,
  type SourceRef,
} from '@kit/notifications'
import { MAX_TASK_TITLE_LEN } from '@kit/tasks'
import * as z from 'zod'
import { type NotificationLocale, notificationMessages } from '../messages'

type Message = { email: EmailContent; slack: { text: string } }
const assignedParams = z.strictObject({ taskTitle: z.string().min(1).max(MAX_TASK_TITLE_LEN) })

const assigned = defineNotificationType<typeof assignedParams, Message, NotificationLocale>({
  category: 'tasks',
  moduleId: 'tasks',
  params: assignedParams,
  channels: ['email', 'slack'],
  defaultOn: ['email', 'slack'],
  render: {
    in_app: ({ params, href, locale }) => ({
      title: notificationMessages.t(locale).taskAssigned,
      body: params.taskTitle,
      href,
    }),
    email: ({ params, href, locale }) => ({
      subject: notificationMessages.t(locale).taskAssigned,
      text: `${params.taskTitle}\n${href}`,
    }),
    slack: ({ params, href, locale }) => ({
      text: `${notificationMessages.t(locale).taskAssigned}: ${params.taskTitle}\n${href}`,
    }),
  },
})

const approvalParams = z.strictObject({})
const approval = defineNotificationType<typeof approvalParams, Message, NotificationLocale>({
  category: 'flows',
  moduleId: 'flows',
  params: approvalParams,
  channels: ['email', 'slack'],
  defaultOn: ['email', 'slack'],
  organizationDestinations: true,
  render: {
    in_app: ({ href, locale }) => ({
      title: notificationMessages.t(locale).approvalRequested,
      body: notificationMessages.t(locale).approvalBody,
      href,
    }),
    email: ({ href, locale }) => ({
      subject: notificationMessages.t(locale).approvalRequested,
      text: `${notificationMessages.t(locale).approvalBody}\n${href}`,
    }),
    slack: ({ href, locale }) => ({
      text: `${notificationMessages.t(locale).approvalBody}\n${href}`,
    }),
  },
})

/** Links are app-owned routes, derived only from the stored source, never request headers. */
function taskSourcePath(source: SourceRef): string {
  if (source.kind !== 'task' || !source.id) throw new Error('Invalid notification source')
  return '/app/tasks'
}

function approvalSourcePath(source: SourceRef): string {
  if (source.kind !== 'flow_approval') throw new Error('Invalid notification source')
  const tuple: unknown = JSON.parse(source.id)
  if (
    !Array.isArray(tuple) ||
    tuple.length !== 2 ||
    typeof tuple[0] !== 'string' ||
    !/^[A-Za-z0-9_-]+$/.test(tuple[0]) ||
    typeof tuple[1] !== 'string' ||
    !tuple[1]
  )
    throw new Error('Invalid notification source')
  return `/app/flows/runs/${encodeURIComponent(tuple[0])}`
}

/** Stored-row render input: `params` is untrusted until the type's schema parses it. */
type DispatchInput = Readonly<{
  orgId: string
  source: SourceRef
  params: unknown
  locale: NotificationLocale
  href: string
}>

/** Type-erased per-type behaviour; callers never branch on a notification type key. */
export type NotificationDispatch = Readonly<{
  definition: RegistryEntry
  sourcePath(source: SourceRef): string
  parseParams(params: unknown): void
  inApp(input: DispatchInput): InboxContent
  email(input: DispatchInput): EmailContent
  slack(input: DispatchInput): string | null
}>

function dispatch<S extends z.ZodType>(
  definition: NotificationDefinition<S, Message, NotificationLocale> & RegistryEntry,
  sourcePath: (source: SourceRef) => string,
): NotificationDispatch {
  const typed = (input: DispatchInput) => ({
    ...input,
    params: parseNotificationParams(definition, input.params),
  })
  return Object.freeze({
    definition,
    sourcePath,
    parseParams: (params: unknown) => {
      parseNotificationParams(definition, params)
    },
    inApp: (input: DispatchInput) => definition.render.in_app(typed(input)),
    email: (input: DispatchInput) => {
      const render = definition.render.email
      if (!render) throw new Error('Notification channel not rendered')
      return render(typed(input))
    },
    slack: (input: DispatchInput) => definition.render.slack?.(typed(input)).text ?? null,
  })
}

function register<S extends z.ZodType>(
  definition: NotificationDefinition<S, Message, NotificationLocale> & RegistryEntry,
  sourcePath: (source: SourceRef) => string,
) {
  return { definition, dispatch: dispatch(definition, sourcePath) }
}

type Registration = Readonly<{ definition: RegistryEntry; dispatch: NotificationDispatch }>
type DefinitionsOf<T extends Record<string, Registration>> = {
  readonly [K in keyof T]: T[K]['definition']
}

function definitionsOf<T extends Record<string, Registration>>(registrations: T) {
  return Object.fromEntries(
    Object.entries(registrations).map(([key, { definition }]) => [key, definition]),
  ) as DefinitionsOf<T>
}

/** The only place a type is added: admission, inbox, email and Slack all derive from this entry. */
const registrations = {
  'tasks.assigned': register(assigned, taskSourcePath),
  'flows.approval_requested': register(approval, approvalSourcePath),
}

export const notificationsDogfoodRegistry = defineNotificationRegistry(definitionsOf(registrations))

const dispatchLookup: ReadonlyMap<string, NotificationDispatch> = new Map(
  Object.entries(registrations).map(([key, registration]) => [key, registration.dispatch]),
)

/** Fails closed: a stored type absent from the registry never renders or delivers. */
export function notificationDispatch(type: string): NotificationDispatch {
  const found = dispatchLookup.get(type)
  if (!found) throw new Error('Unknown notification type')
  return found
}
