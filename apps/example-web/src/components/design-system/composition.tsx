import { compositionSkins } from 'virtual:composition-skins'
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@kit/ui'
import { useState } from 'react'
import { useLocale } from '../../lib/locale'
import { type CompositionCopy, compositionCopy } from '../../messages/composition-catalog'
import { type CompositionSkin, compositionSkinOrder } from './composition-contract'
import { Section } from './section'
import './composition.css'

type Context = 'home' | 'work'
type Status = 'draft' | 'ready'
type RecordItem = { id: string; name: string; status: Status; editable: boolean }

export function Composition() {
  const { locale } = useLocale()
  const t = compositionCopy[locale]
  const [skin, setSkin] = useState<CompositionSkin>(compositionSkins.full ? 'full' : 'native')
  const [context, setContext] = useState<Context>('home')
  const [records, setRecords] = useState<RecordItem[]>([
    { id: 'REC-01', name: 'Field notes', status: 'draft', editable: true },
    { id: 'REC-02', name: 'Archive index', status: 'ready', editable: false },
  ])
  const choice = compositionSkins[skin] ?? compositionSkins.native
  const { scope, bindings } = choice.contexts[context]
  const slot = (kind: 'templates' | 'components', name: string) =>
    bindings[kind][name] === 'shaped' ? `composition-${name}-shaped` : ''
  const skins = compositionSkinOrder.filter((key) => compositionSkins[key])

  return (
    <Section id="composition" title={t.title} description={t.description}>
      <div className="composition-controls">
        <fieldset className="composition-control-group">
          <legend>{t.sample}</legend>
          {(['home', 'work'] as const).map((value) => (
            <Button
              key={value}
              type="button"
              size="sm"
              variant={context === value ? 'default' : 'outline'}
              aria-pressed={context === value}
              onClick={() => setContext(value)}
            >
              {t[value]}
            </Button>
          ))}
        </fieldset>
        <fieldset className="composition-control-group">
          <legend>{t.skin}</legend>
          {skins.map((value) => (
            <Button
              key={value}
              type="button"
              size="sm"
              variant={skin === value ? 'default' : 'outline'}
              aria-pressed={skin === value}
              onClick={() => setSkin(value)}
            >
              {t[value]}
            </Button>
          ))}
        </fieldset>
      </div>
      <div className="composition-coverage" aria-live="polite">
        <strong>{t.coverage}:</strong>{' '}
        {skin === 'native' ? t.gaps : choice.gaps.length ? choice.gaps.join(', ') : t.complete}
      </div>
      <div
        className={`composition-specimen ${scope} ${slot('templates', 'page')}`}
        data-context={context}
      >
        <nav
          className={`composition-navigation ${slot('templates', 'navigation')}`}
          aria-label={t.navigation}
        >
          <strong>Studio / 01</strong>
          <a href="#composition-overview">{t.overview}</a>
          <a href="#composition-collection">{t.collection}</a>
        </nav>
        <div className="composition-main">
          <header id="composition-overview" className="composition-intro">
            <p>{t.eyebrow}</p>
            <h3>{t.heading}</h3>
            <p>{t.intro}</p>
          </header>
          <section
            id="composition-collection"
            className="composition-records"
            aria-label={t.records}
          >
            <div className="composition-records-heading">
              <h4>{t.records}</h4>
              <p>{t.recordsDescription}</p>
            </div>
            <div className={`composition-table ${slot('templates', 'table')}`}>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t.id}</TableHead>
                    <TableHead>{t.name}</TableHead>
                    <TableHead>{t.status}</TableHead>
                    <TableHead>{t.action}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {records.map((record) => (
                    <TableRow key={record.id}>
                      <TableCell>{record.id}</TableCell>
                      <TableCell>{record.name}</TableCell>
                      <TableCell>{t[record.status]}</TableCell>
                      <TableCell>
                        <RecordDialog
                          record={record}
                          t={t}
                          context={context}
                          scope={scope}
                          dialogClass={slot('components', 'dialog')}
                          selectClass={slot('components', 'select')}
                          onSave={(status) =>
                            setRecords((current) =>
                              current.map((item) =>
                                item.id === record.id ? { ...item, status } : item,
                              ),
                            )
                          }
                        />
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          </section>
        </div>
      </div>
    </Section>
  )
}

function RecordDialog({
  record,
  t,
  context,
  scope,
  dialogClass,
  selectClass,
  onSave,
}: {
  record: RecordItem
  t: CompositionCopy
  context: Context
  scope: string
  dialogClass: string
  selectClass: string
  onSave: (status: Status) => void
}) {
  const [open, setOpen] = useState(false)
  const [draft, setDraft] = useState<Status>(record.status)
  const items = [
    { value: 'draft', label: t.draft },
    { value: 'ready', label: t.ready },
  ]
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (next) setDraft(record.status)
        setOpen(next)
      }}
    >
      <DialogTrigger
        render={
          <Button
            type="button"
            variant="outline"
            size="sm"
            aria-label={`${record.editable ? t.edit : t.view} ${record.name}`}
          />
        }
      >
        {record.editable ? t.edit : t.view}
      </DialogTrigger>
      <DialogContent
        className={`${scope} ${dialogClass}`}
        data-context={context}
        closeLabel={t.close}
      >
        <DialogHeader>
          <DialogTitle>{record.name}</DialogTitle>
          <DialogDescription>
            {record.editable ? t.editDescription : t.viewDescription}
          </DialogDescription>
        </DialogHeader>
        {record.editable ? (
          <form
            className="composition-dialog-form"
            onSubmit={(event) => {
              event.preventDefault()
              onSave(draft)
              setOpen(false)
            }}
          >
            <label htmlFor={`composition-status-${record.id}`}>{t.status}</label>
            <Select
              items={items}
              value={draft}
              onValueChange={(value) => {
                if (value === 'draft' || value === 'ready') setDraft(value)
              }}
            >
              <SelectTrigger id={`composition-status-${record.id}`}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent className={`${scope} ${selectClass}`} data-context={context}>
                {items.map((item) => (
                  <SelectItem key={item.value} value={item.value}>
                    {item.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setOpen(false)}>
                {t.cancel}
              </Button>
              <Button type="submit">{t.save}</Button>
            </DialogFooter>
          </form>
        ) : (
          <p>
            <strong>{t.status}:</strong> {t[record.status]}
          </p>
        )}
      </DialogContent>
    </Dialog>
  )
}
