import { WorkerEntrypoint } from 'cloudflare:workers'
import { privateHealthResponse } from '@kit/health'
import { name } from '../package.json'
import type { Env } from './platform/types'

export { default } from './worker'

// create-product names the package after the generated API.
const service = name.slice(name.lastIndexOf('/') + 1)

export class Health extends WorkerEntrypoint<Pick<Env, 'ENVIRONMENT'>> {
  fetch(request: Request) {
    return privateHealthResponse(request, service, this.env.ENVIRONMENT)
  }
}
