import type { AuthFormNotify } from '@kit/auth/react'
import { toast } from 'sonner'

export const authFormNotify: AuthFormNotify = {
  success: (title, description) => toast.success(title, { description }),
  error: (title, description) => toast.error(title, { description }),
  message: (title, description) => toast.message(title, { description }),
}
