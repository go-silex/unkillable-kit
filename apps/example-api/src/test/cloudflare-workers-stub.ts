/** Only the constructor and environment are needed by Node tests. */
export class WorkerEntrypoint<Env = unknown> {
  env: Env
  constructor(_ctx: unknown, env: Env) {
    this.env = env
  }
}
export class WorkflowEntrypoint<Env = unknown> extends WorkerEntrypoint<Env> {}
