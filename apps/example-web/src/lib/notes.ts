import { type UseQueryResult, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { apiFetch } from './api'
import type { CreateNoteValues } from './schemas'

export type Note = { id: string; title: string; body: string; createdAt: number }

export type NotesResponse = { notes: Note[] }

export type NotesQuery = UseQueryResult<NotesResponse>

const notesQueryKey = ['notes'] as const

type NoteMutationHandlers = {
  onError?: (error: unknown) => void
}

export function useNotes() {
  return useQuery({
    queryKey: notesQueryKey,
    queryFn: () => apiFetch<NotesResponse>('/api/notes'),
  })
}

export function useCreateNote(handlers?: NoteMutationHandlers) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (input: CreateNoteValues) =>
      apiFetch('/api/notes', { method: 'POST', body: JSON.stringify(input) }),
    onSuccess: async () => {
      await qc.cancelQueries({ queryKey: ['notes', 'palette'] })
      await qc.invalidateQueries({ queryKey: notesQueryKey })
    },
    ...(handlers?.onError ? { onError: handlers.onError } : {}),
  })
}

export function useDeleteNote(handlers?: NoteMutationHandlers) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (id: string) => apiFetch(`/api/notes/${id}`, { method: 'DELETE' }),
    onSuccess: async () => {
      await qc.cancelQueries({ queryKey: ['notes', 'palette'] })
      await qc.invalidateQueries({ queryKey: notesQueryKey })
    },
    ...(handlers?.onError ? { onError: handlers.onError } : {}),
  })
}
