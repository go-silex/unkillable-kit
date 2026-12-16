import {
  Avatar,
  AvatarFallback,
  Badge,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Field,
  FieldError,
  FieldLabel,
  FormOverlay,
  Input,
  Skeleton,
  Textarea,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@kit/ui'
import { AlertTriangle, Check, Copy, Info, Settings, Trash2 } from 'lucide-react'
import { useId, useRef, useState } from 'react'
import { toast } from 'sonner'
import { identity } from '../../identity/identity'
import { useLocale } from '../../lib/locale'
import { DemoBox, Section } from './section'

export function FeedbackOverlays() {
  const { m } = useLocale()

  return (
    <>
      {/* Feedback */}
      <Section
        id="feedback"
        title={m.dsFeedback}
        description="Badge, Avatar, Skeleton, Sonner toast"
      >
        <div className="grid gap-4 md:grid-cols-2">
          <DemoBox title="Badge">
            <div className="flex flex-wrap gap-2">
              <Badge>Default</Badge>
              <Badge variant="secondary">Secondary</Badge>
              <Badge variant="outline">Outline</Badge>
              <Badge variant="destructive">Destructive</Badge>
              <Badge variant="ghost">Ghost</Badge>
            </div>
          </DemoBox>
          <DemoBox title="Avatar + Skeleton">
            <div className="flex items-center gap-3">
              <Avatar>
                <AvatarFallback>
                  {identity.name
                    .split(' ')
                    .map((word) => word[0])
                    .join('')}
                </AvatarFallback>
              </Avatar>
              <Avatar className="size-10">
                <AvatarFallback>AD</AvatarFallback>
              </Avatar>
              <Skeleton className="h-10 w-10 rounded-full" />
              <div className="space-y-2">
                <Skeleton className="h-3 w-28" />
                <Skeleton className="h-3 w-20" />
              </div>
            </div>
          </DemoBox>
        </div>
        <DemoBox title="Toast (Sonner)">
          <div className="flex flex-wrap gap-2">
            <Button
              variant="outline"
              size="sm"
              onClick={() => toast.success('Success', { description: 'Action completed' })}
            >
              <Check /> Success
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() => toast.error('Error', { description: 'Something failed' })}
            >
              <AlertTriangle /> Error
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() => toast.message('Info', { description: 'Neutral toast' })}
            >
              <Info /> Message
            </Button>
          </div>
        </DemoBox>
      </Section>

      {/* Overlays */}
      <Section id="overlays" title={m.dsOverlays} description="FormOverlay, Dropdown, Tooltip">
        <DemoBox>
          <div className="flex flex-wrap gap-2">
            <CreateOverlayDemo variant="dialog" />
            <CreateOverlayDemo variant="sheet" />
            <DropdownMenu>
              <DropdownMenuTrigger render={<Button variant="secondary">Dropdown</Button>} />
              <DropdownMenuContent align="start">
                <DropdownMenuGroup>
                  <DropdownMenuLabel>Actions</DropdownMenuLabel>
                  <DropdownMenuItem>
                    <Copy /> Copy
                  </DropdownMenuItem>
                  <DropdownMenuItem>
                    <Settings /> Settings
                  </DropdownMenuItem>
                </DropdownMenuGroup>
                <DropdownMenuSeparator />
                <DropdownMenuGroup>
                  <DropdownMenuItem variant="destructive">
                    <Trash2 /> Delete
                  </DropdownMenuItem>
                </DropdownMenuGroup>
              </DropdownMenuContent>
            </DropdownMenu>
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button variant="outline" size="icon-sm">
                    <Info />
                  </Button>
                }
              />
              <TooltipContent>Tooltip content</TooltipContent>
            </Tooltip>
          </div>
        </DemoBox>
      </Section>
    </>
  )
}

function CreateOverlayDemo({ variant }: { variant: 'dialog' | 'sheet' }) {
  const { m } = useLocale()
  const id = useId()
  const [open, setOpen] = useState(false)
  const returnFocusRef = useRef<HTMLButtonElement>(null)
  const [title, setTitle] = useState('')
  const [body, setBody] = useState('')
  const [invalid, setInvalid] = useState(false)
  const [error, setError] = useState<string>()
  const isSheet = variant === 'sheet'

  function close() {
    setOpen(false)
    setTitle('')
    setBody('')
    setInvalid(false)
    setError(undefined)
  }

  return (
    <>
      <Button
        ref={returnFocusRef}
        variant={isSheet ? 'outline' : 'default'}
        onClick={() => setOpen(true)}
      >
        {isSheet ? 'Open Sheet' : 'Open Dialog'}
      </Button>
      <FormOverlay
        variant={variant}
        open={open}
        returnFocusRef={returnFocusRef}
        onOpenChange={(next) => {
          if (!next) close()
        }}
        title={isSheet ? 'Sheet reference' : 'Dialog reference'}
        description={isSheet ? m.dsCreateSheetDescription : m.dsCreateDialogDescription}
        dirty={title !== '' || body !== ''}
        error={error}
        onSubmit={async () => {
          setError(undefined)
          if (!title.trim()) {
            setInvalid(true)
            return
          }
          // The catalogue has no backend; latency makes the pending state visible.
          await new Promise((resolve) => setTimeout(resolve, 600))
          if (title.trim().toLowerCase() === 'demo') {
            setError(m.dsCreateRefusal)
            return
          }
          toast.success(m.itemCreated)
          close()
        }}
        labels={{
          submit: m.save,
          pending: m.saving,
          cancel: m.cancel,
          close: m.formOverlayClose,
          discardTitle: m.formOverlayDiscardTitle,
          discardDescription: m.formOverlayDiscardDescription,
          discardConfirm: m.formOverlayDiscardConfirm,
          discardKeep: m.formOverlayDiscardKeep,
        }}
      >
        <Field>
          <FieldLabel htmlFor={id}>{m.title}</FieldLabel>
          <Input
            id={id}
            value={title}
            onChange={(event) => {
              setTitle(event.target.value)
              setInvalid(false)
              setError(undefined)
            }}
            aria-invalid={invalid || undefined}
            aria-describedby={invalid ? `${id}-error` : undefined}
          />
          {invalid && <FieldError id={`${id}-error`}>{m.errTitleRequired}</FieldError>}
          <p className="text-sm text-muted-foreground">{m.dsCreateRefuse}</p>
        </Field>
        {isSheet && (
          <Field>
            <FieldLabel htmlFor={`${id}-body`}>{m.body}</FieldLabel>
            <Textarea
              id={`${id}-body`}
              value={body}
              onChange={(event) => setBody(event.target.value)}
              rows={8}
            />
          </Field>
        )}
      </FormOverlay>
    </>
  )
}
