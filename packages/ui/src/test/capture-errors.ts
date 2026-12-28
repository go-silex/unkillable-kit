/**
 * Capture synchronous throws + window errors during act.
 * Used to assert Base UI / React runtime contract errors (missing contexts, etc.).
 * An async callback keeps the same listeners until that promise settles.
 */
export function captureRuntimeErrors(run: () => Promise<void>): Promise<Error[]>
export function captureRuntimeErrors(run: () => void): Error[]
export function captureRuntimeErrors(run: () => void | Promise<void>): Error[] | Promise<Error[]> {
  const errors: Error[] = []

  const onError = (event: ErrorEvent) => {
    if (event.error instanceof Error) errors.push(event.error)
    else if (event.message) errors.push(new Error(event.message))
    event.preventDefault()
  }

  window.addEventListener('error', onError)

  // Base UI often logs + throws via React error boundary path / console
  const prevConsoleError = console.error
  console.error = (...args: unknown[]) => {
    const text = args.map(String).join(' ')
    if (/Base UI|MenuGroupContext|must be used within|Missing|Error:/i.test(text)) {
      errors.push(new Error(text))
    }
    prevConsoleError(...args)
  }

  const stop = () => {
    window.removeEventListener('error', onError)
    console.error = prevConsoleError
  }
  const record = (caught: unknown) => {
    errors.push(caught instanceof Error ? caught : new Error(String(caught)))
  }

  try {
    const result = run()
    if (result instanceof Promise) {
      return result.then(
        () => {
          stop()
          return errors
        },
        (caught: unknown) => {
          record(caught)
          stop()
          return errors
        },
      )
    }
  } catch (caught) {
    record(caught)
  }
  stop()
  return errors
}

export function assertNoBaseUiContractErrors(errors: Error[]): void {
  const bad = errors.filter((e) =>
    /Base UI|MenuGroupContext|DialogRootContext|must be used within|TooltipProvider/i.test(
      e.message,
    ),
  )
  if (bad.length > 0) {
    throw new Error(
      `Base UI / component contract error(s):\n${bad.map((e) => e.message).join('\n---\n')}`,
    )
  }
}
