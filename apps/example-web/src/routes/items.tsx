import {
  Button,
  ConfirmationDialog,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Field,
  FieldLabel,
  Input,
  StateBlock,
  StateRegion,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  Textarea,
} from '@kit/ui'
import { useForm } from '@tanstack/react-form'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Pencil, Plus, Trash2 } from 'lucide-react'
import { useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import { PageHeader } from '../components/app-shell'
import { apiErrorToMessage, apiFetch } from '../lib/api'
import { useLocale } from '../lib/locale'
import {
  type CreateItemValues,
  createItemSchema,
  type UpdateItemValues,
  updateItemSchema,
} from '../lib/schemas'

type Item = { id: string; code: string; label: string; description: string; active: boolean }

export type ItemsResponse = { items: Item[] }

const itemsKey = ['items'] as const

export function ItemsPage() {
  const { m } = useLocale()
  const qc = useQueryClient()
  const [createOpen, setCreateOpen] = useState(false)
  const [editItem, setEditItem] = useState<Item | null>(null)
  const [pendingDelete, setPendingDelete] = useState<Item | null>(null)
  const [q, setQ] = useState('')
  const createRef = useRef<HTMLButtonElement>(null)
  const deleteOpenerRef = useRef<HTMLButtonElement>(null)
  const deleteReturnFocusRef = useMemo(
    () => ({
      get current() {
        return deleteOpenerRef.current?.isConnected ? deleteOpenerRef.current : createRef.current
      },
    }),
    [],
  )

  const items = useQuery({
    queryKey: [...itemsKey, q],
    queryFn: () => {
      const qs = q.trim() ? `?q=${encodeURIComponent(q.trim())}` : ''
      return apiFetch<ItemsResponse>(`/api/items${qs}`)
    },
  })

  const createItem = useMutation({
    mutationFn: (input: CreateItemValues) => {
      return apiFetch('/api/items', {
        method: 'POST',
        body: JSON.stringify(input),
      })
    },
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: itemsKey })
      toast.success(m.itemCreated)
    },
    onError: (e) => toast.error(m.error, { description: apiErrorToMessage(e, m) }),
  })

  const updateItem = useMutation({
    mutationFn: (input: UpdateItemValues & { id: string }) => {
      return apiFetch(`/api/items/${input.id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          label: input.label,
          description: input.description,
          active: input.active,
        }),
      })
    },
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: itemsKey })
      toast.success(m.itemUpdated)
      setEditItem(null)
    },
    onError: (e) => toast.error(m.error, { description: apiErrorToMessage(e, m) }),
  })

  const deleteItem = useMutation({
    mutationFn: (id: string) => {
      return apiFetch(`/api/items/${id}`, {
        method: 'DELETE',
      })
    },
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: itemsKey })
      toast.success(m.itemDeleted)
    },
    onError: (e) => toast.error(m.error, { description: apiErrorToMessage(e, m) }),
  })

  const createForm = useForm({
    defaultValues: { code: '', label: '', description: '' },
    onSubmit: async ({ value }) => {
      const parsed = createItemSchema.safeParse(value)
      if (!parsed.success) {
        toast.error(m.error, { description: m.errValidation })
        return
      }
      await createItem.mutateAsync(parsed.data)
      createForm.reset()
      setCreateOpen(false)
    },
  })

  const editForm = useForm({
    defaultValues: { label: '', description: '', active: true },
    onSubmit: async ({ value }) => {
      if (!editItem) return
      const parsed = updateItemSchema.safeParse(value)
      if (!parsed.success) {
        toast.error(m.error, { description: m.errValidation })
        return
      }
      await updateItem.mutateAsync({ id: editItem.id, ...parsed.data })
    },
  })

  const rows = items.data?.items ?? []

  return (
    <div className="space-y-6">
      <PageHeader
        title={m.itemsTitle}
        description={m.itemsDescription}
        actions={
          <Button ref={createRef} type="button" onClick={() => setCreateOpen(true)}>
            <Plus className="size-4" />
            {m.itemCreate}
          </Button>
        }
      />
      <Input
        value={q}
        onChange={(e) => setQ(e.target.value)}
        placeholder={m.itemSearchPlaceholder}
        className="max-w-sm"
      />
      <StateRegion
        label={m.itemsTitle}
        announcement={
          items.isLoading ? m.loading : !items.isError && rows.length === 0 ? m.itemEmptyTitle : ''
        }
      >
        {items.isLoading ? (
          <StateBlock state="loading" title={m.loading} />
        ) : items.isError ? (
          <StateBlock
            state="error"
            title={m.loadFailed}
            description={apiErrorToMessage(items.error, m)}
          />
        ) : rows.length === 0 ? (
          <StateBlock
            state="empty"
            title={m.itemEmptyTitle}
            description={m.itemEmptyDescription}
            action={
              <Button type="button" onClick={() => setCreateOpen(true)}>
                {m.itemCreate}
              </Button>
            }
          />
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{m.itemCode}</TableHead>
                <TableHead>{m.itemLabel}</TableHead>
                <TableHead>{m.itemActive}</TableHead>
                <TableHead className="w-28" />
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((row) => (
                <TableRow key={row.id}>
                  <TableCell className="font-mono text-sm">{row.code}</TableCell>
                  <TableCell className="font-medium">{row.label}</TableCell>
                  <TableCell>{row.active ? m.itemActiveYes : m.itemActiveNo}</TableCell>
                  <TableCell className="text-right">
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      onClick={() => {
                        setEditItem(row)
                        editForm.setFieldValue('label', row.label)
                        editForm.setFieldValue('description', row.description)
                        editForm.setFieldValue('active', row.active)
                      }}
                    >
                      <Pencil className="size-4" />
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      onClick={(event) => {
                        deleteOpenerRef.current = event.currentTarget
                        setPendingDelete(row)
                      }}
                    >
                      <Trash2 className="size-4" />
                    </Button>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </StateRegion>

      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{m.itemCreate}</DialogTitle>
            <DialogDescription>{m.itemsDescription}</DialogDescription>
          </DialogHeader>
          <form
            className="space-y-3"
            onSubmit={(e) => {
              e.preventDefault()
              void createForm.handleSubmit().catch(() => {
                // createItem onError toasted; keep the dialog and the draft.
              })
            }}
          >
            <createForm.Field name="code">
              {(f) => (
                <Field>
                  <FieldLabel>{m.itemCode}</FieldLabel>
                  <Input value={f.state.value} onChange={(e) => f.handleChange(e.target.value)} />
                </Field>
              )}
            </createForm.Field>
            <createForm.Field name="label">
              {(f) => (
                <Field>
                  <FieldLabel>{m.itemLabel}</FieldLabel>
                  <Input value={f.state.value} onChange={(e) => f.handleChange(e.target.value)} />
                </Field>
              )}
            </createForm.Field>
            <createForm.Field name="description">
              {(f) => (
                <Field>
                  <FieldLabel>{m.itemDescription}</FieldLabel>
                  <Textarea
                    value={f.state.value}
                    onChange={(e) => f.handleChange(e.target.value)}
                  />
                </Field>
              )}
            </createForm.Field>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setCreateOpen(false)}>
                {m.cancel}
              </Button>
              <Button type="submit" disabled={createItem.isPending}>
                {m.save}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog open={!!editItem} onOpenChange={(o) => !o && setEditItem(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{m.itemEdit}</DialogTitle>
            <DialogDescription>{editItem?.code}</DialogDescription>
          </DialogHeader>
          <form
            className="space-y-3"
            onSubmit={(e) => {
              e.preventDefault()
              void editForm.handleSubmit().catch(() => {
                // updateItem onError toasted; keep the dialog and the draft.
              })
            }}
          >
            <editForm.Field name="label">
              {(f) => (
                <Field>
                  <FieldLabel>{m.itemLabel}</FieldLabel>
                  <Input value={f.state.value} onChange={(e) => f.handleChange(e.target.value)} />
                </Field>
              )}
            </editForm.Field>
            <editForm.Field name="description">
              {(f) => (
                <Field>
                  <FieldLabel>{m.itemDescription}</FieldLabel>
                  <Textarea
                    value={f.state.value}
                    onChange={(e) => f.handleChange(e.target.value)}
                  />
                </Field>
              )}
            </editForm.Field>
            <editForm.Field name="active">
              {(f) => (
                <label className="flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={f.state.value}
                    onChange={(e) => f.handleChange(e.target.checked)}
                  />
                  {m.itemActive}
                </label>
              )}
            </editForm.Field>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setEditItem(null)}>
                {m.cancel}
              </Button>
              <Button type="submit" disabled={updateItem.isPending}>
                {m.save}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <ConfirmationDialog
        open={!!pendingDelete}
        onOpenChange={(open) => {
          if (!open) setPendingDelete(null)
        }}
        title={m.itemDeleteConfirmTitle}
        description={pendingDelete ? `${pendingDelete.code} — ${pendingDelete.label}` : ''}
        labels={{ confirm: m.delete, cancel: m.cancel, pending: m.loading }}
        returnFocusRef={deleteReturnFocusRef}
        onConfirm={async () => {
          if (pendingDelete) await deleteItem.mutateAsync(pendingDelete.id)
        }}
        onError={() => {
          // deleteItem onError already toasted in the active locale.
        }}
      />
    </div>
  )
}
