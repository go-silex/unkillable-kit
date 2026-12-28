import {
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Label,
  LocaleSwitcher,
  Separator,
  type Theme,
  useTheme,
} from '@kit/ui'
import { AccountPasswordForm } from '../components/account-password-form'
import { AccountProfileForm } from '../components/account-profile-form'
import { PageHeader, useLogout } from '../components/app-shell'
import { RepresentationJournal } from '../components/representation-journal'
import { useMe } from '../lib/auth'
import { localeLabels } from '../lib/i18n'
import { useLocale } from '../lib/locale'

export function SettingsPage() {
  const { m, locale, setLocale, locales, showSwitcher } = useLocale()
  const { theme, setTheme } = useTheme()
  const me = useMe()
  const logout = useLogout()

  const themes: { id: Theme; label: string }[] = [
    { id: 'light', label: m.themeLight },
    { id: 'dark', label: m.themeDark },
    { id: 'system', label: m.themeSystem },
  ]

  return (
    <div>
      <PageHeader title={m.settings} description={m.settingsDesc} />

      <div className="grid max-w-2xl gap-4">
        <Card>
          <CardHeader>
            <CardTitle className="text-base">{m.appearance}</CardTitle>
            <CardDescription>
              {m.themeLight} / {m.themeDark} / {m.themeSystem}
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-wrap gap-2">
            {themes.map((t) => (
              <Button
                key={t.id}
                type="button"
                size="sm"
                variant={theme === t.id ? 'default' : 'outline'}
                onClick={() => setTheme(t.id)}
              >
                {t.label}
              </Button>
            ))}
          </CardContent>
        </Card>

        {showSwitcher ? (
          <Card>
            <CardHeader>
              <CardTitle className="text-base">{m.language}</CardTitle>
            </CardHeader>
            <CardContent>
              <LocaleSwitcher
                locales={locales}
                value={locale}
                onChange={setLocale}
                labels={localeLabels}
                activeVariant="default"
                inactiveVariant="outline"
              />
            </CardContent>
          </Card>
        ) : null}

        <Card id="profile">
          <CardHeader>
            <CardTitle className="text-base">{m.account}</CardTitle>
            <CardDescription>{m.session}</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4 text-sm">
            <div className="flex items-center justify-between gap-4">
              <Label>{m.email}</Label>
              <span className="text-xs text-muted-foreground">{me.data?.email ?? '—'}</span>
            </div>
            <Separator />
            <AccountProfileForm />
            <Separator />
            <div className="flex items-center justify-between gap-4">
              <Label>{m.navOrgs}</Label>
              <span className="text-muted-foreground">
                {me.data?.orgs?.map((o) => o.slug).join(', ') || '—'}
              </span>
            </div>
            <Separator />
            <Button type="button" variant="outline" size="sm" onClick={() => void logout()}>
              {m.logout}
            </Button>
          </CardContent>
        </Card>

        <RepresentationJournal />

        <Card id="password">
          <CardHeader>
            <CardTitle className="text-base">{m.changePasswordTitle}</CardTitle>
            <CardDescription>{m.changePasswordDesc}</CardDescription>
          </CardHeader>
          <CardContent>
            <AccountPasswordForm />
          </CardContent>
        </Card>
      </div>
    </div>
  )
}
