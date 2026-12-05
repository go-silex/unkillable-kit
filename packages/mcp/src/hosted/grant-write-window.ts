/** Let the Workers KV write window elapse after a successful provider call. */
export function waitForGrantWriteWindow(): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, 1_000)
  })
}
