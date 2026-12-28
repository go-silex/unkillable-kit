import { cn, LocaleSwitcher } from '@kit/ui'
import type { ReactNode } from 'react'
import { identity } from '../identity/identity'
import { useLocale } from '../lib/locale'
import { BrandMark } from './brand-mark'

/** Centered auth chrome. Login omits the name line and interpolates it into the title. */
export function AuthPage({
  title,
  description,
  showName = false,
  children,
}: {
  title: ReactNode
  description: ReactNode
  showName?: boolean
  children: ReactNode
}) {
  const { locale, setLocale, locales } = useLocale()
  return (
    <div className="flex min-h-svh flex-col items-center justify-center gap-6 bg-background p-6 md:p-10">
      <LocaleSwitcher
        className="absolute top-4 right-4"
        locales={locales}
        value={locale}
        onChange={setLocale}
      />
      <div className={cn('flex w-full max-w-sm flex-col gap-6')}>
        <div className="flex flex-col items-center gap-2 text-center">
          <BrandMark />
          {showName ? <p className="text-sm font-semibold">{identity.name}</p> : null}
          <h1 className="text-xl font-bold">{title}</h1>
          <p className="text-sm text-muted-foreground">{description}</p>
        </div>
        {children}
      </div>
    </div>
  )
}
