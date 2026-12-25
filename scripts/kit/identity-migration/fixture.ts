import { mkdirSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { root as kit, write } from '../lib/dogfood-fixture.ts'

/** An early App without a shell: literals on the page, a title and an icon. */
const plain: Record<string, string> = {
  'package.json': '{ "name": "acme-web", "private": true, "type": "module" }\n',
  'vite.config.ts': 'export default {}\n',
  'index.html': `<!doctype html>
<html lang="en">
  <head>
    <!-- <title>Old draft</title> -->
    <title>Acme &amp; Co</title>
    <meta name="application-name" content="Acme" />
    <link rel="icon" href="/favicon.svg" />
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/src/main.ts"></script>
  </body>
</html>
`,
  'public/favicon.svg':
    '<svg xmlns="http://www.w3.org/2000/svg"><circle r="8" fill="#136f63"/></svg>\n',
  'src/main.ts': `import './style.css'

document.getElementById('root')!.textContent = 'Signed in'
`,
  'src/style.css': `body {
  margin: 0;
  color: #17212b;
  background: #f7f8fa;
  font-family: Georgia, serif;
}

.banner {
  border: 1px solid #c2410c;
}
`,
}

/** An earlier generated shell: literal identity, Kit styles and Product token files. */
const shell: Record<string, string> = {
  'package.json': '{ "name": "acme-console", "private": true, "type": "module" }\n',
  'vite.config.ts': `import tailwindcss from '@tailwindcss/vite'

export default { plugins: [tailwindcss()] }
`,
  'index.html': `<!doctype html>
<html lang="en">
  <head>
    <title></title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/src/main.ts"></script>
  </body>
</html>
`,
  'public/logo.svg': '<svg xmlns="http://www.w3.org/2000/svg"><rect width="8" height="8"/></svg>\n',
  'src/main.ts': `import { identity } from './identity/identity'
import './index.css'
import './admin'

document.title = identity.name
document.getElementById('root')!.className = 'bg-background text-primary'
`,
  'src/admin.ts': "import './admin.css'\n",
  'src/admin.css': `.admin {
  --primary: #7c2d12;
}
`,
  'src/index.css': `@import "@kit/ui/base.css";
@import "./identity/tokens.css";

@source "./**/*.{ts,tsx}";
`,
  'src/identity/identity.ts': `// Identité « Acme » — 🎨
export const identity = {
  name: 'Acme Console',
  logo: '/logo.svg',
  storageKeys: { theme: 'acme.theme', locale: 'acme.locale', organization: 'acme.organization' },
}
`,
  'src/identity/tokens.css': `/* Couleurs — 🎨 */
:root {
  --primary: #136f63;
  --primary-foreground: #ffffff;
  --radius: 0.875rem;
  --font-sans: "Avenir Next", sans-serif;
}

.dark {
  --primary: #7dd3c0;
  --primary-foreground: #0b2b26;
}
`,
}

const legacyApps = { 'apps/acme-web': plain, 'apps/acme-console': shell }
export type LegacyName = keyof typeof legacyApps

/** Installed dependencies are borrowed from the Kit UI Package, which every checkout carries. */
export function writeLegacyApp(checkout: string, app: LegacyName, extra = {}) {
  for (const [path, content] of Object.entries({ ...legacyApps[app], ...extra }))
    write(checkout, `${app}/${path}`, content as string)
  write(checkout, `${app}/.gitignore`, 'node_modules\n')
  const modules = join(checkout, app, 'node_modules')
  mkdirSync(join(modules, '@kit'), { recursive: true })
  for (const name of ['vite', '@tailwindcss'])
    symlinkSync(join(kit, 'packages/ui/node_modules', name), join(modules, name))
  symlinkSync(join(kit, 'packages/ui'), join(modules, '@kit/ui'))
}
