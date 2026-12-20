# Surface gallery

Read-only local previews of Kit surfaces from synthetic data. Each preview is the output of the renderer that serves the surface.

```sh
bun run gallery   # writes .gallery/index.html and prints its file:// URL
```

No signed-in user, server, database, Worker binding or credential is required. Rebuild after a source change. The page is a static snapshot.

Collection calls pure renderers with synthetic `.test` data. It does not start Workers, open sessions, set maintenance mode, issue grants or send mail. Each preview is a sandboxed `srcdoc` frame without same-origin access, forms, popups, top navigation or network requests. The command writes only `.gallery/index.html` and refuses to replace a file there that it did not write.

An App opts in with `src/gallery.preview.ts` or `src/gallery.preview.tsx` exporting `galleryPreviews`. The structural contract is [`contract.ts`](contract.ts); Apps do not import it. An App with `vite.config.ts` is loaded through its own Vite. An omitted App contributes nothing.

`bun run test:gallery` compares previews with production responses and checks that collection makes no request.
