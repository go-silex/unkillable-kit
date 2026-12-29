import type { KitVisibility } from '@kit/types'
import {
  ActivatableTableRow,
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@kit/ui'
import { memo } from 'react'
import type { Messages } from '../messages/fr'

export type TaskRow = {
  id: string
  title: string
  stageId: string
  visibility: KitVisibility
}

type Props = {
  tasks: TaskRow[] | undefined
  selectedId: string | null
  onSelect: (id: string) => void
  stageLabel: (id: string) => string
  m: Messages
}

export const TaskList = memo(function TaskList({
  tasks,
  selectedId,
  onSelect,
  stageLabel,
  m,
}: Props) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>{m.tasksList}</CardTitle>
      </CardHeader>
      <CardContent>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{m.taskTitle}</TableHead>
              <TableHead>{m.taskStage}</TableHead>
              <TableHead>{m.taskVisibility}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {tasks?.map((t) => (
              <ActivatableTableRow
                key={t.id}
                data-state={selectedId === t.id ? 'selected' : undefined}
                aria-current={selectedId === t.id ? 'true' : undefined}
              >
                <TableCell>
                  <Button
                    type="button"
                    variant="link"
                    className="h-auto cursor-pointer select-text border-0 p-0 text-foreground"
                    data-row-action
                    onClick={() => onSelect(t.id)}
                  >
                    {t.title}
                  </Button>
                </TableCell>
                <TableCell>{stageLabel(t.stageId)}</TableCell>
                <TableCell>
                  <Badge variant={t.visibility === 'internal' ? 'secondary' : 'default'}>
                    {t.visibility === 'internal'
                      ? m.taskVisibilityInternal
                      : m.taskVisibilityShared}
                  </Badge>
                </TableCell>
              </ActivatableTableRow>
            ))}
          </TableBody>
        </Table>
      </CardContent>
    </Card>
  )
})
