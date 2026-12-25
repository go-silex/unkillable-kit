# Migrate an existing App identity

An opt-in move from an App's own styles, names and assets to a
[typed Visual Identity](../../../docs/kit/ui-kit.md#typed-visual-identity). It reads the App as it is
today and never reruns the starter generator. Only a Product-owned `apps/<name>` is accepted. Nothing
else in the checkout changes.

## Plan

From the Product root, with dependencies installed:

```sh
bun run identity:migrate migrate apps/acme-web \
  --document config/product/identity/DESIGN.md
```

The command prints every place that carries identity, the proposed edits, and the conflicts that
remain. It writes nothing.

- `--document` is the target, a [DESIGN.md](../../../docs/kit/playbooks/design-document.md) in this
  checkout. Keep it in `config/product/identity/` so that several Apps can share it. It is the file
  to edit; the command only reads it. It must resolve on its own, including contrast. Without this
  option, the App's own values become the identity, even if a shared document exists.
  In a Product made by `create-product`, it is the document that
  [`build.ts`](../../../docs/kit/playbooks/design-document.md#product-identity) also reads. The
  command never runs `build.ts`: a notice says that a Skin or `overrides` added there are not in the
  target.

The plan is text only: it compiles no CSS and renders no page. It neither copies the App nor runs its
code, and it does not read its Vite, PostCSS or Tailwind configuration, which can change the result.
Look at the App itself before and after the migration.

## Decide

Each place has an ID and one of these choices:

| Choice  | Source                                                        | Identity                         |
| ------- | ------------------------------------------------------------- | -------------------------------- |
| `keep`  | Unchanged                                                     | Records the value as an override |
| `adopt` | The declaration is removed, or the text or reference replaced | Supplies the value               |
| `local` | Unchanged                                                     | Does not record or project it    |

A place that nothing competes with is kept. The owner decides when:

- the target or another place gives the same property a different value;
- the value has no exact typed form, for example `rgb()`, an alpha color or a `px` radius;
- the mapping is inferred, for example a color written on `body` or a file named `logo`;
- a token is scoped, conditional, in a cascade layer, or loads before `@kit/ui`;
- the styles or components contain other hard-coded colors or fonts;
- the styles set an `--identity-*` variable. In a cascade layer or before `@kit/ui`, it would lose to
  the identity, so `local` also keeps the identity from setting that variable;
- a file in `src/` is named `logo`. It stays as it is: the identity only takes files of `public/`;
- the shell's `src/identity/identity.ts` has no literal name that the command can read.

Put the choices in a JSON file outside the App's `src/` and `public/`, then print the plan again with
`--decisions choices.json`:

```json
{
  "index.html#title": "keep",
  "src/style.css#body color": "adopt",
  "src/style.css#custom": "local"
}
```

Keep custom CSS that the identity cannot express: it still loads after the identity. For one token,
adopt every declaration or leave every declaration local. A page color or font that you adopt also
reads its token, so it counts as one of them. If you adopt its `.dark` value, adopt its
`:root` value too: a kept `:root` loads after the identity and would also decide dark mode, so a
different value is a conflict. Adopting a name is refused while a component still spells the old one.

Read the notices too: remote and package stylesheets, stylesheets that nothing loads or that are not
plain CSS, such as Sass, and `theme-color` are reported but not mapped. Storage keys are never
changed.

## Apply

Repeat the command with the printed ID:

```sh
bun run identity:migrate migrate apps/acme-web \
  --document config/product/identity/DESIGN.md --decisions choices.json --plan <id>
```

The ID covers the App's sources, the target and its path, the decisions and the result. The command
reads the document again just before it writes. Any change since that plan, or any remaining
conflict, stops it before it writes. It then creates `src/visual-identity/` and imports it before the
App's own declarations:

- `identity.json` is the input for `resolveVisualIdentity`, for renderers that do not use CSS. It
  combines the target with the values that this App keeps, under `overrides`;
- `identity.css` declares only the tokens that the identity supplies;
- `migration.json` names the document and holds the original files for restoration. Keep it as long
  as you want that option. Only your user can read it.

These files are generated together. Do not edit them.

## Repeat or change the identity

Repeating the command without `--plan` changes nothing. It reports `unchanged` only if the
document's values, its path, the decisions and the generated files are the ones that were applied. It
also lists the files it had edited that you have changed since. It does not check the App's other
files.

If a generated file changed, the command names it, leaves it as it is and stops. Put it back, for
example with Git, and make the change in the document.

After a change to the document, nothing updates the migrated Apps automatically: `build.ts` writes
only its own `outputs`, and its `--check` does not compare these Apps. Repeating the migration command
reports the difference. For each App, restore it, then plan and apply again with the same decisions.
Do the same to change a decision. If `restore` kept `src/visual-identity/`, delete it before you plan
again; applying creates it again under the same path.

## Restore

```sh
bun run identity:migrate restore apps/acme-web
bun run identity:migrate restore apps/acme-web --plan <id>
```

The first command prints a plan and writes nothing; the second puts back the exact original bytes and
removes `src/visual-identity/`. It refuses as a whole if a migrated file or `migration.json` has changed
since, even in its formatting, so later work is not lost; use Git in that case.

If any other file in `src/` or `public/`, or `package.json`, was added, changed or deleted since the
migration, it may use the generated files, and only the App's build knows under which name. `restore`
then puts back the original files but keeps `src/visual-identity/`, and its plan says so. Delete the
directory yourself once no file uses it. `restore` does not look at files elsewhere, such as
`vite.config.ts`, tests outside `src/` or another App: if one of them reads the generated files,
change it before you accept a plan that says `remove`.

A failed application puts back every file it had replaced and leaves `src/visual-identity/` there,
because a file saved meanwhile may use it. Run `restore` to remove it. If you keep an edit that makes
`restore` refuse, delete the directory yourself once no file uses it.

## Concurrent edits

A save made while either command runs is never overwritten, even after the last check. Each file is
swapped with its replacement in one step, and the version that came out is checked afterwards. If it
is not the expected one, or a program still has it open for writing, it goes back to its path as the
same file and the command refuses.

- If a file changed twice during its replacement, the newest version stays in the App and the
  message gives the location of the earlier one.
- If a newer edit prevents a failed application from being undone, the command stops there and
  keeps the originals. `restore` then lists the edited files.
- If the process is killed, a `.identity-migration-*` directory remains in the App. It may hold an
  edit, so both commands refuse until you have reviewed it and moved it out. If their message says
  so, first move the `bundle` directory in it back to `src/visual-identity`: the App may use it, and
  it holds the originals. `restore` then finishes the return.
- `restore` removes `src/visual-identity/` only after it has read the App twice without it and found
  it restored. A file saved after that, for example from an editor that still shows the migrated
  version, comes after the restoration: undo it in the editor.

## Limits

- An App that reads a file generated by `config/product/identity/build.ts`, or a shell that already
  projects `src/identity/identity.ts`, needs no migration. The command refuses it and names the
  source to edit. In a Product that has `build.ts`, the file that `create-product` sets up for its web
  App is always refused, whatever it contains. An output that you added elsewhere is recognized only
  by the "Generated by" line that `build.ts` writes: without it, the command reads the file as the
  App's own and can propose to edit it, so run `build.ts` first to put the line back. Naming the same
  `DESIGN.md` does not by itself cause a refusal.
- Links are refused in `src`, `public` and the root files that the command reads.
- Only `index.html` and files in `src/` are edited. A stylesheet in `public/` that would need an edit
  is a conflict: move it to `src/` first.
- A tag of `index.html` that a browser could read in another way, for example with a stray quote, is
  listed for you to acknowledge and is never edited.
- A file with an access control list, or an App directory with a default one, is refused before any
  write: a replaced file keeps its permission bits, not its list. So is a file whose user or group is
  not the one that a new file in the App directory gets.
- A logo is recognized by its file name only.
- Writing needs Linux: only its kernel can tell whether a replaced file is still open for writing.
  On another platform, or a filesystem without this support, the command refuses and changes
  nothing. The plans of a migration and of a restoration work everywhere.

`bun run test:identity-migration` runs the whole path on synthetic Apps with and without a shell.
