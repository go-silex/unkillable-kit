import { describe, expect, it } from 'vitest'
import { parseMessage } from './blocks'

const plain = (text: string) => ({ type: 'plain_text', text })
const withBlock = (block: unknown) => ({ text: 'Fallback', blocks: [block] })
const dividers = (n: number) => ({
  text: 'Fallback',
  blocks: Array.from({ length: n }, () => ({ type: 'divider' })),
})

const bounds = [
  { field: 'message text', max: 4000, input: (n: number) => ({ text: 'x'.repeat(n) }) },
  {
    field: 'section text',
    max: 3000,
    input: (n: number) => withBlock({ type: 'section', text: plain('x'.repeat(n)) }),
  },
  {
    field: 'section field count',
    max: 10,
    input: (n: number) =>
      withBlock({ type: 'section', fields: Array.from({ length: n }, () => plain('Field')) }),
  },
  {
    field: 'section field text',
    max: 2000,
    input: (n: number) => withBlock({ type: 'section', fields: [plain('x'.repeat(n))] }),
  },
  {
    field: 'header text',
    max: 150,
    input: (n: number) => withBlock({ type: 'header', text: plain('x'.repeat(n)) }),
  },
  {
    field: 'context element count',
    max: 10,
    input: (n: number) =>
      withBlock({ type: 'context', elements: Array.from({ length: n }, () => plain('Context')) }),
  },
  {
    field: 'context element text',
    max: 3000,
    input: (n: number) => withBlock({ type: 'context', elements: [plain('x'.repeat(n))] }),
  },
  { field: 'message block count', max: 50, input: dividers },
  {
    field: 'block ID',
    max: 255,
    input: (n: number) => withBlock({ type: 'divider', block_id: 'x'.repeat(n) }),
  },
]

describe('Slack message validation', () => {
  it.each(bounds)('accepts $field at $max and refuses one more', ({ max, input }) => {
    const valid = input(max)
    expect(parseMessage(valid)).toEqual(valid)
    expect(parseMessage(input(max + 1))).toBeNull()
  })

  it.each([
    ['blank fallback', { text: ' \t\n' }],
    ['blank section text', withBlock({ type: 'section', text: plain(' ') })],
    ['lone surrogate in fallback', { text: '\uD800' }],
    ['lone surrogate in a field', withBlock({ type: 'section', fields: [plain('x\uDC00')] })],
    ['unknown block type', withBlock({ type: 'actions', elements: [] })],
    ['extra block property', withBlock({ type: 'divider', unknown: true })],
    [
      'extra nested text property',
      withBlock({ type: 'header', text: { ...plain('Hi'), verbatim: true } }),
    ],
    ['extra message property', { text: 'Fallback', attachments: [] }],
    ['header with mrkdwn', withBlock({ type: 'header', text: { type: 'mrkdwn', text: 'Hi' } })],
    ['empty section', withBlock({ type: 'section' })],
    ['empty fields', withBlock({ type: 'section', fields: [] })],
    ['empty context', withBlock({ type: 'context', elements: [] })],
    ['empty block ID', withBlock({ type: 'divider', block_id: '' })],
    [
      'duplicate block IDs',
      {
        text: 'Fallback',
        blocks: [
          { type: 'divider', block_id: 'same' },
          { type: 'header', text: plain('Hi'), block_id: 'same' },
        ],
      },
    ],
  ])('refuses %s', (_label, input) => {
    expect(parseMessage(input)).toBeNull()
  })

  it('preserves valid Unicode and allowed text flags', () => {
    const message = withBlock({
      type: 'section',
      text: { type: 'mrkdwn', text: '✅ 🧪 &lt;!channel&gt;', verbatim: true },
    })
    expect(parseMessage(message)).toEqual(message)
  })
})
