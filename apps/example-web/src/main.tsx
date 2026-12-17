import { ThemeProvider, Toaster, TooltipProvider, useTheme } from '@kit/ui'
import { HotkeysProvider } from '@tanstack/react-hotkeys'
import { QueryClientProvider } from '@tanstack/react-query'
import { createRouter, RouterProvider } from '@tanstack/react-router'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { identity } from './identity/identity'
import { configureImpersonation } from './lib/impersonation'
import { LocaleProvider } from './lib/locale'
import { installExceptionCapture } from './lib/observability'
import { createAppQueryClient } from './lib/query-client'
import { routeTree } from './routeTree'

// Before rendering, so startup errors are captured too. No-op unless opted in.
installExceptionCapture()

const queryClient = createAppQueryClient()

const router = createRouter({
  routeTree,
  context: { queryClient },
})
configureImpersonation(queryClient, () => router.invalidate())

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router
  }
}

function ThemedToaster() {
  const { resolved } = useTheme()
  return <Toaster theme={resolved} richColors closeButton position="bottom-right" />
}

const root = document.getElementById('root')
if (!root) throw new Error('root missing')

createRoot(root).render(
  <StrictMode>
    <ThemeProvider storageKey={identity.storageKeys.theme}>
      <LocaleProvider>
        <QueryClientProvider client={queryClient}>
          <HotkeysProvider>
            <TooltipProvider>
              <RouterProvider router={router} />
              <ThemedToaster />
            </TooltipProvider>
          </HotkeysProvider>
        </QueryClientProvider>
      </LocaleProvider>
    </ThemeProvider>
  </StrictMode>,
)
