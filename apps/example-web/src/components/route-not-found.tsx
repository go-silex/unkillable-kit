import { buttonVariants, Card, CardContent, CardDescription, CardHeader, CardTitle } from '@kit/ui'
import { Link } from '@tanstack/react-router'
import { identity } from '../identity/identity'
import { useLocale } from '../lib/locale'
import { BrandMark } from './brand-mark'

export function RouteNotFound() {
  const { m } = useLocale()
  return (
    <main className="flex min-h-svh items-center justify-center p-8">
      <Card className="w-full max-w-md text-center">
        <CardHeader>
          <div className="flex flex-col items-center gap-2">
            <BrandMark />
            <p className="text-sm font-semibold">{identity.name}</p>
          </div>
          <CardTitle>{m.notFoundTitle}</CardTitle>
          <CardDescription>{m.notFoundDesc}</CardDescription>
        </CardHeader>
        <CardContent>
          <Link to="/" className={buttonVariants()}>
            {m.backToHome}
          </Link>
        </CardContent>
      </Card>
    </main>
  )
}
