import type { VisualIdentityLayer } from '@kit/ui/visual-identity'

type Identity = Omit<VisualIdentityLayer, 'displayName' | 'contexts'> & {
  name: string
  storageKeys: { theme: string; locale: string }
}

/** Synthetic Visual Identity; Products use their own name, tokens and local assets. */
export const identity: Identity = {
  name: 'Northstar Example',
  assets: { logo: 'northstar.svg', icon: 'northstar.svg' },
  modes: {
    light: {
      colors: {
        background: '#f5f3ff',
        'muted-foreground': '#595267',
        primary: '#513bab',
        'primary-foreground': '#ffffff',
      },
    },
    dark: {
      colors: { background: '#18132d', primary: '#c4b5fd', 'primary-foreground': '#18132d' },
    },
  },
  storageKeys: { theme: 'kit.theme', locale: 'kit.locale' },
}

export const identityInitials = identity.name
  .split(' ')
  .map((word) => word[0])
  .join('')

export function identityAssetUrl(path: string, base = import.meta.env.BASE_URL): string {
  return base + path.replace(/^(?:\.\/|\/)/, '')
}
