# @kit/tasks

Incubating task contracts, visibility and persistence. It does not own application authentication or product workflows. Exports: `@kit/tasks`, `@kit/tasks/schema`, `@kit/tasks/repos`. No Worker bindings.

Create links only through `insertLink`. It requires both endpoints in the link Organization, enforces cycle checks per link kind, and allows a single incoming `parent`. Rejected links are not stored. It does not inspect or repair graphs already stored.
