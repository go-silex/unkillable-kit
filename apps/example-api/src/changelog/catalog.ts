import { defineChangelog } from '@kit/changelog'
import { release100 } from './release-1-0-0'
import { release110 } from './release-1-1-0'

// The demo has no media because it does not upload any objects.
export const catalog = defineChangelog({
  locales: ['fr', 'en'],
  defaultLocale: 'fr',
  releases: [release100, release110],
})
