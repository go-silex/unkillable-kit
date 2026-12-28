import { Button, Empty, EmptyDescription, EmptyHeader, EmptyTitle, Skeleton } from '@kit/ui'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ListTodo, Plus } from 'lucide-react'
import {
  type Dispatch,
  type ReactNode,
  type SetStateAction,
  useMemo,
  useRef,
  useState,
} from 'react'
import { toast } from 'sonner'
import { PageHeader } from '../components/app-shell'
import { LoadError } from '../components/load-error'
import { apiErrorToMessage, apiFetch } from '../lib/api'
import { useLocale } from '../lib/locale'
import { useOrgContext } from '../lib/org-context'
import { TaskCommentsPanel } from './tasks-comments-panel'
import { TaskCreateDialog, type TaskCreateInput } from './tasks-create-dialog'
import { TaskList, type TaskRow } from './tasks-list'

type StageRow = {
  id: string
  label: string
  boardKey: string
  isTerminal: boolean
}

function draftKey(orgId: string, taskId: string) {
  return JSON.stringify([orgId, taskId])
}

function TasksOrgBody({
  orgId,
  drafts,
  setDrafts,
}: {
  orgId: string
  drafts: Record<string, string>
  setDrafts: Dispatch<SetStateAction<Record<string, string>>>
}) {
  const { m } = useLocale()
  const qc = useQueryClient()
  const [open, setOpen] = useState(false)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const returnFocusRef = useRef<HTMLButtonElement>(null)
  const orgHeaders = { 'X-Org-Id': orgId }
  const commentBody = selectedId ? (drafts[draftKey(orgId, selectedId)] ?? '') : ''

  const tasks = useQuery({
    queryKey: ['tasks', orgId, orgHeaders],
    queryFn: () =>
      apiFetch<{ tasks: TaskRow[] }>('/api/tasks', {
        headers: orgHeaders,
      }),
  })

  const stages = useQuery({
    queryKey: ['task-stages', orgId, orgHeaders],
    queryFn: () =>
      apiFetch<{ stages: StageRow[] }>('/api/tasks/stages', {
        headers: orgHeaders,
      }),
  })

  const comments = useQuery({
    queryKey: ['task-comments', orgId, selectedId, orgHeaders],
    enabled: selectedId !== null,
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
    mutationFn: (input: TaskCreateInput) =>
      apiFetch('/api/tasks', {
        method: 'POST',
        headers: orgHeaders,
        body: JSON.stringify(input),
      }),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ['tasks', orgId] })
      toast.success(m.taskCreated)
      setOpen(false)
    },
    onError: (e) => toast.error(m.error, { description: apiErrorToMessage(e, m) }),
  })

  const addComment = useMutation({
    mutationFn: ({ taskId, body }: { taskId: string; body: string }) =>
      apiFetch(`/api/tasks/${taskId}/comments`, {
        method: 'POST',
        headers: orgHeaders,
        body: JSON.stringify({ body: body.trim(), visibility: 'shared' }),
      }),
    onSuccess: async (_result, { taskId, body }) => {
      await qc.invalidateQueries({
        queryKey: ['task-comments', orgId, taskId, orgHeaders],
        exact: true,
      })
      setDrafts((current) => {
        const key = draftKey(orgId, taskId)
        if (current[key] !== body) return current
        const next = { ...current }
        delete next[key]
        return next
      })
      toast.success(m.taskCommentAdded)
    },
    onError: (e) => toast.error(m.error, { description: apiErrorToMessage(e, m) }),
  })

  let tasksBody: ReactNode
  if (tasks.isLoading) {
    tasksBody = <Skeleton className="h-40 w-full" />
  } else if (tasks.isError) {
    tasksBody = <LoadError m={m} error={tasks.error} alert onRetry={() => void tasks.refetch()} />
  } else if ((tasks.data?.tasks.length ?? 0) === 0) {
    tasksBody = (
      <Empty>
        <EmptyHeader>
          <ListTodo className="size-8 text-muted-foreground" />
          <EmptyTitle>{m.tasksEmpty}</EmptyTitle>
          <EmptyDescription>{m.tasksEmptyDesc}</EmptyDescription>
        </EmptyHeader>
      </Empty>
    )
  } else {
    tasksBody = (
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
            if (!selectedId) return
            setDrafts((current) => ({
              ...current,
              [draftKey(orgId, selectedId)]: body,
            }))
          }}
          onAddComment={() => {
            if (!selectedId) return
            addComment.mutate({ taskId: selectedId, body: commentBody })
          }}
          pending={addComment.isPending}
        />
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
      {tasksBody}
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

export function TasksPage() {
  const { m } = useLocale()
  const { activeOrgId } = useOrgContext()
  const [drafts, setDrafts] = useState<Record<string, string>>({})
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
    <TasksOrgBody key={activeOrgId} orgId={activeOrgId} drafts={drafts} setDrafts={setDrafts} />
  )
}
