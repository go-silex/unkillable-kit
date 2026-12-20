# Kit glossary

Core Kit terms. It governs prose and renames nothing; Kit terms stay untranslated. Product domain words live in each Product's own glossary, which never redefines a Kit term. Decisions behind these terms: [ADR index](docs/kit/architecture/index.md).

## Composition

- **Kit** — the reusable capability system that Products compose. _Avoid_: boilerplate.
- **Product** — separately owned software composing Kit capabilities with its own domain.
- **Package** — a Kit-owned capability published as `@kit/<name>`; never depends on an App, never holds Product domain. _Avoid_: library, module, service.
- **App** — a deployable (Worker, single-page app, MCP server) that composes Packages. _Avoid_: service, project, site.
- **Kit App** — an App the Kit owns (example or starter); a Product carries it unchanged or omits it.
- **Omitted Kit App** — a Kit App a Product declared it does not carry; the Product holds none of its files or proofs.
- **Example App** — a synthetic Kit App that exercises Packages against real interfaces; never a Product starting copy.
- **Visual Identity** — display name, asset references and visual roles shared by rendering surfaces; a **Skin** is a reusable set of visual choices a document can inherit and override. _Avoid_: theme.

## Tenancy and authority

- **Deployment** — one running instance of a Product with its own data and secrets; nothing spans two Deployments. _Avoid_: tenant, environment.
- **Organization** — the boundary isolating data and authority; users, API keys, agents and runs act inside one. _Avoid_: tenant, account, workspace.
- **Module** — a governed capability, usable only when available in the Deployment, enabled by the Organization, and granted to the member's Organization Role. Unavailable or disabled reads as not found; missing grant is forbidden.
- **Platform Role** — a role across all Organizations of a Deployment; it is not Organization access (cross-Organization reads are audited opt-ins, writes break-glass).
- **Organization Role** — a role inside one Organization; it carries **Role–module grants**, which are live policy for the next request, never for a run already under way.
- **Impersonation** — an authorized operator acting with another User's rights in one shared Organization while staying accountable as the real actor; never a union of both rights.
- **Capability Grant** — the maximum authority a run may hold, minted server-side from Module policy and the server-owned tool registry; never built from a plan, client or agent claim.
- **Effective Authority** — the Capability Grant narrowed by plan permits and the tool registry; a plan never widens it.
- **Runner View** — the sealed record a run executes from, fixed at creation; it never stores the full grant allowance. _Avoid_: snapshot (unqualified).

## Notifications

- **Notification** — what one User is told about one source resource in its Organization; read once seen, resolved once the action is done.
- **Notification type** — the declared kind of Notification (stable key such as `tasks.assigned`, grouped in a category), declared in code.
- **Notification rule** — one level's (Deployment, Organization, User) on/off choice for a type, category or all types on one Channel; a locked rule binds lower levels.
- **Channel** — a way to reach a User or an Organization destination: in-app Inbox, email, Slack, or App-defined. A **Mandatory Channel** cannot be turned off by any rule and never bypasses access.
- **Delivery** — the hand-off to one recipient on one Channel, tracked until sent, failed or skipped; it may take several attempts.
- **Inbox** — where one User reads their Notifications in one Organization; no rule turns it off.

## Execution and inference

- **Durable execution** — work whose progress must survive a crash or eviction; its **Durable owner** is the one runtime that persists and resumes it ([ADR-0018](docs/kit/architecture/adr/0018-durable-execution-ownership.md)).
- **Profile** — a server-configured name selecting one AI Gateway dynamic route `dynamic/<name>`; not a provider or model id. The **Inference connector** Package calls it ([ADR-0029](docs/kit/architecture/adr/0029-inference-connector-ai-gateway.md)).
- **Automation** — AI-assisted work a Product declares under a stable key with a Profile, a ceiling and a Product default. CI or merge automation is not an Automation.
- **Instruction revision** — one immutable version of an Organization's instructions for an Automation; proven by an **Instruction trial**, then made the **Active revision**. Each admission records an **Instruction pin** that replays and retries reuse ([ADR-0032](docs/kit/architecture/adr/0032-tested-automation-instructions.md)).
