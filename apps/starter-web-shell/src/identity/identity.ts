import type { VisualIdentityLayer } from '@kit/ui/visual-identity'

type Identity = Omit<VisualIdentityLayer, 'displayName' | 'contexts'> & {
  name: string
  storageKeys: { theme: string; locale: string; organization: string }
}

/** Product-owned identity. Optional logo and icon paths are relative to public/. */
export const identity: Identity = {
  name: 'Starter Web Shell',
  storageKeys: {
    theme: 'starter-web-shell.theme',
    locale: 'starter-web-shell.locale',
    organization: 'starter-web-shell.organization',
  },
}

export function identityAssetUrl(path: string, base = import.meta.env.BASE_URL): string {
  return base + path.replace(/^(?:\.\/|\/)/, '')
}
