import {
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Input,
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
  StateBlock,
  StateRegion,
  Table,
  TableBody,
  TableCell,
  TableHeader,
  TableRow,
} from '@kit/ui'
import {
  type ColumnFiltersState,
  createColumnHelper,
  FlexRender,
  useTable,
} from '@tanstack/react-table'
import { Plus, Trash2 } from 'lucide-react'
import { type MouseEventHandler, useMemo, useState } from 'react'
import { apiErrorToMessage } from '../lib/api'
import { useLocale } from '../lib/locale'
import type { Note, NotesQuery } from '../lib/notes'
import { type ListTableFeatures, listTableFeatures } from './list-table'
import { SafeMarkdown } from './safe-markdown'
import { SortableTableHead } from './sortable-table-head'

type BodyFilter = 'all' | 'with' | 'empty'

const col = createColumnHelper<ListTableFeatures, Note>()

/** Stable fallback: a fresh `[]` on every render would invalidate the table's row models. */
const NO_NOTES: Note[] = []

const revealSelectedNote = (row: HTMLTableRowElement | null) =>
  row?.scrollIntoView?.({ block: 'nearest' })

function statusMessage(notes: NotesQuery, hasData: boolean, loading: string, empty: string) {
  if (notes.isLoading) return loading
  return !(notes.isError || hasData) ? empty : ''
}

export function NotesTable({
  selectedNoteId,
  notes,
  onDelete,
  onCreate,
}: {
  selectedNoteId?: string
  notes: NotesQuery
  onDelete: (note: Note, opener: HTMLButtonElement) => void
  onCreate: MouseEventHandler<HTMLButtonElement>
}) {
  const { m } = useLocale()
  const [globalFilter, setGlobalFilter] = useState('')
  const [bodyFilter, setBodyFilter] = useState<BodyFilter>('all')
  const [columnFilters, setColumnFilters] = useState<ColumnFiltersState>([])

  const data = notes.data?.notes ?? NO_NOTES

  const columns = useMemo(
    () =>
      col.columns([
        col.accessor('title', {
          header: m.title,
          enableSorting: true,
          filterFn: 'includesString',
          cell: (info) => <span className="font-medium">{info.getValue()}</span>,
        }),
        col.accessor('body', {
          header: m.body,
          enableSorting: true,
          // Custom filter for empty / with body
          filterFn: (row, _id, value: Exclude<BodyFilter, 'all'>) => {
            const body = (row.getValue('body') as string | undefined)?.trim() ?? ''
            return value === 'with' ? body.length > 0 : body.length === 0
          },
          cell: (info) => {
            const body = info.getValue()
            if (!body?.trim()) {
              return <span className="text-muted-foreground">—</span>
            }
            return (
              <div className="prose prose-sm dark:prose-invert line-clamp-3 max-w-md text-muted-foreground [&_p]:m-0">
                <SafeMarkdown>{body}</SafeMarkdown>
              </div>
            )
          },
        }),
        col.display({
          id: 'actions',
          enableSorting: false,
          header: () => null,
          cell: ({ row }) => (
            <div className="text-right">
              <Button
                type="button"
                size="icon-sm"
                variant="ghost"
                aria-label={m.delete}
                onClick={(event) => onDelete(row.original, event.currentTarget)}
              >
                <Trash2 className="text-destructive" />
              </Button>
            </div>
          ),
        }),
      ]),
    [m.title, m.body, m.delete, onDelete],
  )

  const filterItems = useMemo(
    () => [
      { value: 'all' as const, label: m.tableFilterAll },
      { value: 'with' as const, label: m.tableFilterWithBody },
      { value: 'empty' as const, label: m.tableFilterEmptyBody },
    ],
    [m.tableFilterAll, m.tableFilterWithBody, m.tableFilterEmptyBody],
  )

  // Sorting stays table-owned; the search box and body select own their filter slices.
  const table = useTable({
    features: listTableFeatures,
    data,
    columns,
    getRowId: (row) => row.id,
    state: {
      globalFilter,
      columnFilters,
    },
    onGlobalFilterChange: setGlobalFilter,
    onColumnFiltersChange: setColumnFilters,
    globalFilterFn: 'includesString',
  })

  const setBodyFilterValue = (value: BodyFilter) => {
    setBodyFilter(value)
    setColumnFilters(value === 'all' ? [] : [{ id: 'body', value }])
  }

  const rows = table.getRowModel().rows
  const hasSourceData = data.length > 0

  return (
    <Card>
      <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <CardTitle className="text-base">{m.notes}</CardTitle>
        {hasSourceData ? (
          <div className="flex w-full flex-col gap-2 sm:w-auto sm:flex-row sm:items-center">
            <Input
              value={globalFilter}
              onChange={(e) => setGlobalFilter(e.target.value)}
              placeholder={m.tableSearch}
              className="sm:w-56"
              aria-label={m.tableSearch}
            />
            <Select
              items={filterItems}
              value={bodyFilter}
              onValueChange={(v) => {
                if (v === 'all' || v === 'with' || v === 'empty') setBodyFilterValue(v)
              }}
            >
              <SelectTrigger className="sm:w-40" aria-label={m.tableFilter}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectGroup>
                  {filterItems.map((item) => (
                    <SelectItem key={item.value} value={item.value}>
                      {item.label}
                    </SelectItem>
                  ))}
                </SelectGroup>
              </SelectContent>
            </Select>
          </div>
        ) : null}
      </CardHeader>
      <CardContent>
        <StateRegion
          label={m.notes}
          announcement={statusMessage(notes, hasSourceData, m.loading, m.empty)}
        >
          {notes.isLoading ? (
            <StateBlock state="loading" title={m.loading} />
          ) : notes.isError ? (
            <StateBlock
              state="error"
              className="border border-dashed border-destructive/40 py-12"
              title={m.loadFailed}
              description={apiErrorToMessage(notes.error, m)}
              action={
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    void notes.refetch()
                  }}
                >
                  {m.retry}
                </Button>
              }
            />
          ) : !hasSourceData ? (
            <StateBlock
              state="empty"
              className="border border-dashed border-border py-12"
              icon={<Plus className="size-4" aria-hidden />}
              title={m.empty}
              description={m.notesDesc}
              action={
                <Button variant="secondary" size="sm" onClick={onCreate}>
                  <Plus />
                  {m.createNote}
                </Button>
              }
            />
          ) : rows.length === 0 ? (
            <p className="py-8 text-center text-sm text-muted-foreground">{m.tableNoResults}</p>
          ) : (
            <Table>
              <TableHeader>
                {table.getHeaderGroups().map((hg) => (
                  <TableRow key={hg.id}>
                    {hg.headers.map((header) => (
                      <SortableTableHead
                        key={header.id}
                        header={header}
                        sortHint={m.tableSortHint}
                        className={header.column.id === 'actions' ? 'w-[100px]' : undefined}
                      />
                    ))}
                  </TableRow>
                ))}
              </TableHeader>
              <TableBody>
                {rows.map((row) => {
                  const selected = row.original.id === selectedNoteId
                  return (
                    <TableRow
                      key={row.original.id}
                      ref={selected ? revealSelectedNote : undefined}
                      aria-current={selected || undefined}
                      data-state={selected ? 'selected' : undefined}
                    >
                      {row.getAllCells().map((cell) => (
                        <TableCell key={cell.id}>
                          <FlexRender cell={cell} />
                        </TableCell>
                      ))}
                    </TableRow>
                  )
                })}
              </TableBody>
            </Table>
          )}
        </StateRegion>
      </CardContent>
    </Card>
  )
}
