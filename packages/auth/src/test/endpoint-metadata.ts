export function readEndpointMetadata(value: unknown) {
  if (typeof value !== 'function') return
  const { path, options } = value as {
    path?: string
    options?: { method?: unknown; body?: unknown; metadata?: { SERVER_ONLY?: boolean } }
  }
  return {
    path,
    options,
    method: options?.method,
    body: options?.body,
    metadata: options?.metadata,
  }
}
