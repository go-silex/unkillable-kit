# Surface gallery

A read-only local page that previews the Kit's real surfaces from synthetic data. Each preview
is the output of the renderer that serves the surface, so a source change shows up in both.

## Open it

```sh
bun run gallery   # writes .gallery/index.html and prints its file:// URL
```

Open the printed URL in a browser. No signed-in user, application server, database, Worker
binding or credential is needed. Rebuild after a source change; the page is a static snapshot.

Run only one `bun run gallery` at a time per checkout. Overlapping builds can fail when
both try to create `.gallery/guidance.md`.

For a separate preview while a build runs, use `--html`. It writes the page to stdout
without touching `.gallery/`. Open the printed path in your browser.

```sh
preview_dir=$(mktemp -d) &&
  bun run gallery --html > "$preview_dir/index.html" &&
  printf '%s\n' "$preview_dir/index.html"
```

Choose the surface, a viewport (390, 768 or 1440 px), light or dark mode, English or French, the
visual context and, for email, HTML or plain text. **Neutral fallback** counts the Visual Identity
properties a surface takes from the Kit neutral defaults; open **Properties** for the list.

## Guidance for coding agents

`bun run gallery` also writes `.gallery/guidance.md` from the same collection. It lists the surfaces
with their renderers, modes and contexts, each resolved identity with the layer that supplies
each value, the neutral baseline, the layout and component slots with their Skin gaps, and the
`@kit/ui` components with their uses in the Example App. Each context links to its preview.

- Computed values and authored text are in separate sections. Imported names and notes appear
  only as escaped JSON strings; rationale files are linked, never copied.
- Values are the typed identity, not computed CSS. Stylesheets a preview declares in
  `overrideStyles`, such as the web shell's `src/identity/tokens.css`, win over them; the
  guidance links those files next to the identity.
- The file is a snapshot. Rebuild it after changing an override or after adopting or removing a
  Skin. The command deletes the previous guidance first, so a failed build leaves none.
- Generation reads local files only and calls no model. It does not edit `AGENTS.md` or any
  other instruction file; point an agent to the guidance yourself.

## What it shows

| Owner                    | Surfaces                                                              | Renderer                        |
| ------------------------ | --------------------------------------------------------------------- | ------------------------------- |
| Kit                      | Consent, consent with a loopback redirect, local authorization errors | `packages/mcp/src/hosted/`      |
| Kit                      | Magic link, invitation, password reset, welcome, address proof        | `packages/email/src/templates/` |
| Kit                      | Synthetic Skin specimen, in English                                   | `scripts/kit/skin/`             |
| `apps/starter-api`       | Maintenance without estimate, with an estimate ahead and overdue      | `src/maintenance/page.ts`       |
| `apps/starter-web-shell` | Sign-in, loading, session error, error, not found                     | `src/pages/`, `src/shell/`      |

Kit surfaces use three visual contexts: Kit neutral, a synthetic Product and its handout context.
The specimen shows Kit neutral and the two contexts of its Skin.
An App previews itself with its own resolved identity.

## Read-only by construction

- Collection calls pure renderers with synthetic `.test` data. It does not start Workers, open
  sessions, set maintenance mode, issue grants or send mail.
- Each preview is a sandboxed `srcdoc` frame without same-origin access, forms, popups or top
  navigation, under a policy that refuses network requests. Controls in a preview are inert.
- Links in a preview stay visible but do not navigate. Images an App serves from `public/`
  travel inline.
- The choices change only the preview. Nothing is saved or exported. The command writes only
  `.gallery/index.html` and `.gallery/guidance.md`, and refuses to replace a file there that it
  did not write.

## App previews

An App opts in with `src/gallery.preview.ts` or `src/gallery.preview.tsx` exporting
`galleryPreviews`. The structural contract is in [`contract.ts`](contract.ts); Apps do not import
it. Each entry renders the App's own sources:

- `id`, `group`, `title` and `source` (relative to the App) identify it.
- `modes` and `contexts` list the variants it supports. Leave them out for light and dark with
  the App's default context.
- `render({ locale, mode, context })` returns `html`, optionally `text`, a shared `stylesheet`
  and the resolved `identity` used for the neutral-fallback report and the guidance. With an
  identity, it can also return the `bindings` and `gaps` of `resolveLocalSkin`, and files
  relative to the App: `overrideStyles`, the stylesheets loaded after the identity's projection,
  and `rationale`, the explanations of its choices.

An App with `vite.config.ts` is loaded through its own Vite, so CSS and asset imports resolve as
in its build. An omitted App contributes nothing, so a Product without the Example App builds the
same gallery from the Apps it carries.

The admin catalog of `apps/example-web` embeds the Kit surfaces under **Surfaces** with the same
viewer, behind its existing access rules.

## Check

`bun run test:gallery` compares previews with their production responses, builds the gallery
for a checkout without the Example App and checks that collection makes no request. It also
installs, overrides, upgrades and removes a disposable Skin and checks the guidance each time.
