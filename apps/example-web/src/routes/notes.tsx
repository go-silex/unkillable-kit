import { Button, ConfirmationDialog } from '@kit/ui'
import { useHotkey } from '@tanstack/react-hotkeys'
import { useSearch } from '@tanstack/react-router'
import { Plus } from 'lucide-react'
import { type MouseEvent, useCallback, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import { PageHeader } from '../components/app-shell'
import { NotesCreateDialog } from '../components/notes-create-dialog'
import { NotesTable } from '../components/notes-table'
import { SafeMarkdown } from '../components/safe-markdown'
import { apiErrorToMessage } from '../lib/api'
import { useLocale } from '../lib/locale'
import { type Note, useDeleteNote, useNotes } from '../lib/notes'

export function NotesPage() {
  const { m } = useLocale()
  const { noteId, reveal } = useSearch({ from: '/app/notes' })
  const [open, setOpen] = useState(false)
  const openerRef = useRef<HTMLElement>(null)
  const deleteOpenerRef = useRef<HTMLElement>(null)
  const headerCreateRef = useRef<HTMLButtonElement>(null)
  const returnFocusRef = useMemo(
    () => ({
      get current() {
        const opener = openerRef.current
        return opener?.isConnected ? opener : headerCreateRef.current
      },
    }),
    [],
  )
  const deleteReturnFocusRef = useMemo(
    () => ({
      get current() {
        const opener = deleteOpenerRef.current
        return opener?.isConnected ? opener : headerCreateRef.current
      },
    }),
    [],
  )
  const [pendingDelete, setPendingDelete] = useState<Note | null>(null)
  const notes = useNotes()
  const deleteNote = useDeleteNote({
    onError: (error) => toast.error(m.error, { description: apiErrorToMessage(error, m) }),
  })

  useHotkey(
    'Mod+Shift+N',
    () => {
      if (open) return
      const focused = document.activeElement
      openerRef.current =
        focused instanceof HTMLElement && focused !== document.body ? focused : null
      setOpen(true)
    },
    { preventDefault: true },
  )

  const openDelete = useCallback((note: Note, opener: HTMLButtonElement) => {
    deleteOpenerRef.current = opener
    setPendingDelete(note)
  }, [])

  function openCreate(event: MouseEvent<HTMLButtonElement>) {
    openerRef.current = event.currentTarget
    setOpen(true)
  }

  return (
    <div>
      <PageHeader
        title={m.notes}
        description={m.notesDesc}
        actions={
          <Button ref={headerCreateRef} onClick={openCreate}>
            <Plus />
            {m.createNote}
          </Button>
        }
      />

      <NotesTable
        key={JSON.stringify([noteId, reveal])}
        notes={notes}
        selectedNoteId={noteId}
        onDelete={openDelete}
        onCreate={openCreate}
      />

      <NotesCreateDialog open={open} onOpenChange={setOpen} returnFocusRef={returnFocusRef} />

      <ConfirmationDialog
        open={!!pendingDelete}
        onOpenChange={(v) => {
          if (!v) setPendingDelete(null)
        }}
        title={m.delete}
        description={m.confirmDelete}
        labels={{ confirm: m.delete, cancel: m.cancel, pending: m.loading }}
        returnFocusRef={deleteReturnFocusRef}
        onConfirm={async () => {
          if (!pendingDelete) return
          await deleteNote.mutateAsync(pendingDelete.id)
          toast.success(m.noteDeleted)
        }}
        onError={() => {
          // useDeleteNote onError already toasted in the active locale.
        }}
      >
        {pendingDelete ? (
          <div className="space-y-2">
            <p className="text-sm font-medium text-foreground">{pendingDelete.title}</p>
            {pendingDelete.body?.trim() ? (
              <div className="prose prose-sm dark:prose-invert max-w-none text-muted-foreground">
                <SafeMarkdown>{pendingDelete.body}</SafeMarkdown>
              </div>
            ) : null}
          </div>
        ) : null}
      </ConfirmationDialog>
    </div>
  )
}
