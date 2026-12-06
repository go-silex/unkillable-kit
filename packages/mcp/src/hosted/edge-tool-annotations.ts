import { EdgeFastMCP, type EdgeTool } from 'fastmcp/edge'
import { catalogueToolAnnotations, type ToolDef } from '../catalogue'
import { MCP_PATH } from './host-policy'

type Annotations = NonNullable<ToolDef['annotations']>
export type HostedEdgeTool<T> = EdgeTool<T> & { annotations?: Annotations }
type AnnotationMap = ReadonlyMap<string, Annotations>

// The only part of FastMCP's serialized JSON-RPC envelope this adapter reads.
type EdgeReply = {
  jsonrpc?: string
  result?: { tools?: { name: string; annotations?: Annotations }[] }
}

function annotate(reply: EdgeReply | null, annotations: AnnotationMap): boolean {
  // FastMCP Edge emits `result.tools` only for tools/list. Do not recurse into tool results.
  const tools = reply?.result?.tools
  if (reply?.jsonrpc !== '2.0' || !Array.isArray(tools)) return false
  let changed = false
  for (const tool of tools) {
    if (typeof tool?.name !== 'string' || Object.hasOwn(tool, 'annotations')) {
      continue
    }
    const hints = annotations.get(tool.name)
    if (hints === undefined) continue
    tool.annotations = hints
    changed = true
  }
  return changed
}

function annotateJson(text: string, annotations: AnnotationMap): string {
  // FastMCP uses compact JSON. Avoid parsing calls, refusals, and other non-list replies.
  if (!text.includes('"tools":[')) return text
  let reply: EdgeReply | EdgeReply[] | null
  try {
    reply = JSON.parse(text) as typeof reply
  } catch {
    return text
  }
  let changed = false
  for (const item of Array.isArray(reply) ? reply : [reply]) {
    if (annotate(item, annotations)) changed = true
  }
  return changed ? JSON.stringify(reply) : text
}

/** FastMCP Edge compatibility adapter; remove when the supported peer emits annotations itself. */
export class HostedEdgeFastMCP extends EdgeFastMCP {
  #annotations?: Map<string, Annotations>

  override addTool<T>(
    tool: HostedEdgeTool<T> & { [catalogueToolAnnotations]?: Annotations },
  ): this {
    super.addTool(tool)
    const annotations = tool.annotations ?? tool[catalogueToolAnnotations]
    if (annotations === undefined) {
      // Edge's latest registration of a name replaces the whole earlier definition.
      this.#annotations?.delete(tool.name)
    } else {
      this.#annotations ??= new Map()
      this.#annotations.set(tool.name, annotations)
    }
    return this
  }

  async fetchWithAnnotations(request: Request): Promise<Response> {
    const response = await this.fetch(request)
    const annotations = this.#annotations
    if (
      !annotations?.size ||
      request.method !== 'POST' ||
      response.status !== 200 ||
      new URL(request.url).pathname !== MCP_PATH
    ) {
      return response
    }
    const mediaType = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase()
    if (
      !response.body ||
      response.headers.has('content-encoding') ||
      (mediaType !== 'application/json' && mediaType !== 'text/event-stream')
    ) {
      return response
    }

    // Edge's stateless POST replies are finite: JSON or one compact `data:` record per reply.
    // Leave GET streams and all other transports to FastMCP.
    const original = await response.clone().text()
    const body =
      mediaType === 'application/json'
        ? annotateJson(original, annotations)
        : original.replace(/^data: (.+)(?=\n\n)/gm, (line, json: string) => {
            const annotated = annotateJson(json, annotations)
            return annotated === json ? line : `data: ${annotated}`
          })
    if (body === original) return response
    await response.body.cancel()
    const outgoing = new Response(body, response)
    outgoing.headers.delete('content-length')
    return outgoing
  }
}
