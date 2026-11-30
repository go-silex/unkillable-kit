import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Button,
} from '@kit/ui'
import { useHotkey } from '@tanstack/react-hotkeys'
import { useSearch } from '@tanstack/react-router'
import { Plus } from 'lucide-react'
import { type MouseEvent, useMemo, useRef, useState } from 'react'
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
  const [pendingDelete, setPendingDelete] = useState<Note | null>(null)
  const notes = useNotes()
  const deleteNote = useDeleteNote()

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
        onDelete={setPendingDelete}
        onCreate={openCreate}
      />

      <NotesCreateDialog open={open} onOpenChange={setOpen} returnFocusRef={returnFocusRef} />

      <AlertDialog
        open={!!pendingDelete}
        onOpenChange={(v) => {
          if (!v) setPendingDelete(null)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{m.delete}</AlertDialogTitle>
            <AlertDialogDescription>{m.confirmDelete}</AlertDialogDescription>
          </AlertDialogHeader>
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
          <AlertDialogFooter>
            <AlertDialogCancel>{m.cancel}</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={deleteNote.isPending}
              onClick={() =>
                pendingDelete &&
                deleteNote.mutate(pendingDelete.id, {
                  onSuccess: () => {
                    toast.success(m.noteDeleted)
                    setPendingDelete(null)
                  },
                  onError: (e) => toast.error(m.error, { description: apiErrorToMessage(e, m) }),
                })
              }
            >
              {m.delete}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
