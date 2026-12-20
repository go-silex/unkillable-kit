import { Button, Empty, EmptyDescription, EmptyHeader, EmptyTitle, Skeleton } from '@kit/ui'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ListTodo, Plus } from 'lucide-react'
import { useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import { PageHeader } from '../components/app-shell'
import { apiErrorToMessage, apiFetch } from '../lib/api'
import { useLocale } from '../lib/locale'
import { useOrgContext } from '../lib/org-context'
import { TaskCommentsPanel } from './tasks-comments-panel'
import { TaskCreateDialog } from './tasks-create-dialog'
import { TaskList, type TaskRow } from './tasks-list'

type StageRow = {
  id: string
  label: string
  boardKey: string
  isTerminal: boolean
}

export function TasksPage() {
  const { m } = useLocale()
  const { activeOrgId } = useOrgContext()
  const qc = useQueryClient()
  const [open, setOpen] = useState(false)
  const returnFocusRef = useRef<HTMLButtonElement>(null)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [commentDrafts, setCommentDrafts] = useState<Record<string, string>>({})
  const draftKey = (orgId: string, taskId: string) => JSON.stringify([orgId, taskId])
  const commentBody =
    activeOrgId && selectedId ? (commentDrafts[draftKey(activeOrgId, selectedId)] ?? '') : ''

  const orgHeaders = useMemo(
    () => (activeOrgId ? { 'X-Org-Id': activeOrgId } : undefined),
    [activeOrgId],
  )

  const tasks = useQuery({
    queryKey: ['tasks', activeOrgId, orgHeaders],
    enabled: Boolean(activeOrgId),
    queryFn: () =>
      apiFetch<{ tasks: TaskRow[] }>('/api/tasks', {
        headers: orgHeaders,
      }),
  })

  const stages = useQuery({
    queryKey: ['task-stages', activeOrgId, orgHeaders],
    enabled: Boolean(activeOrgId),
    queryFn: () =>
      apiFetch<{ stages: StageRow[] }>('/api/tasks/stages', {
        headers: orgHeaders,
      }),
  })

  const comments = useQuery({
    queryKey: ['task-comments', activeOrgId, selectedId, orgHeaders],
    enabled: Boolean(activeOrgId && selectedId),
    queryFn: () =>
      apiFetch<{ comments: { id: string; body: string; visibility: string; createdAt: number }[] }>(
        `/api/tasks/${selectedId}/comments`,
        { headers: orgHeaders },
      ),
  })

  const stageLabel = useMemo(() => {
    const map = new Map((stages.data?.stages ?? []).map((s) => [s.id, s.label]))
    return (id: string) => map.get(id) ?? id
  }, [stages.data?.stages])

  const createTask = useMutation({
    mutationFn: (input: {
      title: string
      description?: string
      visibility: 'internal' | 'shared'
      boardKey: string
    }) =>
      apiFetch('/api/tasks', {
        method: 'POST',
        headers: orgHeaders,
        body: JSON.stringify(input),
      }),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ['tasks', activeOrgId] })
      toast.success(m.taskCreated)
      setOpen(false)
    },
    onError: (e) => toast.error(m.error, { description: apiErrorToMessage(e, m) }),
  })

  const addComment = useMutation({
    mutationFn: ({ orgId, taskId, body }: { orgId: string; taskId: string; body: string }) =>
      apiFetch(`/api/tasks/${taskId}/comments`, {
        method: 'POST',
        headers: { 'X-Org-Id': orgId },
        body: JSON.stringify({ body: body.trim(), visibility: 'shared' }),
      }),
    onSuccess: async (_result, { orgId, taskId, body }) => {
      await qc.invalidateQueries({
        queryKey: ['task-comments', orgId, taskId, { 'X-Org-Id': orgId }],
        exact: true,
      })
      setCommentDrafts((drafts) => {
        const key = draftKey(orgId, taskId)
        if (drafts[key] !== body) return drafts
        const next = { ...drafts }
        delete next[key]
        return next
      })
      toast.success(m.taskCommentAdded)
    },
    onError: (e) => toast.error(m.error, { description: apiErrorToMessage(e, m) }),
  })

  if (!activeOrgId) {
    return (
      <div className="space-y-4">
        <PageHeader title={m.navTasks} description={m.tasksDesc} />
        <Empty>
          <EmptyHeader>
            <EmptyTitle>{m.orgPickerEmpty}</EmptyTitle>
            <EmptyDescription>{m.tasksNeedOrg}</EmptyDescription>
          </EmptyHeader>
        </Empty>
      </div>
    )
  }

  return (
    <div className="space-y-6">
      <PageHeader
        title={m.navTasks}
        description={m.tasksDesc}
        actions={
          <Button ref={returnFocusRef} type="button" onClick={() => setOpen(true)}>
            <Plus className="size-4" />
            {m.taskCreate}
          </Button>
        }
      />

      {tasks.isLoading ? (
        <Skeleton className="h-40 w-full" />
      ) : tasks.isError ? (
        <div
          role="alert"
          className="flex flex-col items-center justify-center gap-3 rounded-lg border border-dashed border-destructive/40 py-12 text-center"
        >
          <p className="text-sm font-medium text-destructive">{m.loadFailed}</p>
          <p className="max-w-sm text-xs text-muted-foreground">
            {apiErrorToMessage(tasks.error, m)}
          </p>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() => {
              void tasks.refetch()
            }}
          >
            {m.retry}
          </Button>
        </div>
      ) : (tasks.data?.tasks.length ?? 0) === 0 ? (
        <Empty>
          <EmptyHeader>
            <ListTodo className="size-8 text-muted-foreground" />
            <EmptyTitle>{m.tasksEmpty}</EmptyTitle>
            <EmptyDescription>{m.tasksEmptyDesc}</EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <div className="grid gap-4 lg:grid-cols-[1fr_20rem]">
          <TaskList
            tasks={tasks.data?.tasks}
            selectedId={selectedId}
            onSelect={setSelectedId}
            stageLabel={stageLabel}
            m={m}
          />

          <TaskCommentsPanel
            m={m}
            selectedId={selectedId}
            comments={comments.data?.comments}
            loading={comments.isLoading}
            isError={comments.isError}
            error={comments.error}
            onRetry={() => {
              void comments.refetch()
            }}
            commentBody={commentBody}
            onCommentBodyChange={(body) => {
              if (selectedId) {
                setCommentDrafts((drafts) => ({
                  ...drafts,
                  [draftKey(activeOrgId, selectedId)]: body,
                }))
              }
            }}
            onAddComment={() => {
              if (selectedId)
                addComment.mutate({ orgId: activeOrgId, taskId: selectedId, body: commentBody })
            }}
            pending={addComment.isPending}
          />
        </div>
      )}

      <TaskCreateDialog
        open={open}
        returnFocusRef={returnFocusRef}
        onOpenChange={setOpen}
        m={m}
        pending={createTask.isPending}
        onSubmit={async (input) => {
          await createTask.mutateAsync(input)
        }}
      />
    </div>
  )
}
