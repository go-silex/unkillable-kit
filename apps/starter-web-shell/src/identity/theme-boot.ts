import { readBrowserDisplayPreferences } from '@kit/ui/display-preferences'
import { identity } from './identity'

const root = document.documentElement
const { colorMode } = readBrowserDisplayPreferences(
  { locales: [root.lang], defaultLocale: root.lang },
  identity.storageKeys,
)
root.classList.toggle('dark', colorMode === 'dark')
