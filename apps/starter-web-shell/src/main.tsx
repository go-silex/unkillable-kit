import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App, createAppQueryClient } from './app'
import { createAppRouter } from './router'

const root = document.getElementById('root')
if (!root) throw new Error('root missing')

createRoot(root).render(
  <StrictMode>
    <App router={createAppRouter()} queryClient={createAppQueryClient()} />
  </StrictMode>,
)
