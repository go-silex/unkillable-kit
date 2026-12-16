import { useState } from 'react'
import { identity, identityAssetUrl } from '../identity/identity'

/** Decorative alongside the Product name, even if the configured file fails to load. */
export function BrandMark() {
  const [unavailable, setUnavailable] = useState(false)
  const logo = identity.assets?.logo
  if (logo && !unavailable) {
    return (
      <img
        src={identityAssetUrl(logo)}
        alt=""
        className="size-8 shrink-0 rounded-md object-contain"
        onError={() => setUnavailable(true)}
      />
    )
  }
  return (
    <span
      aria-hidden="true"
      className="flex size-8 shrink-0 items-center justify-center rounded-md bg-primary font-semibold text-primary-foreground"
    >
      {identity.name.trim().charAt(0).toUpperCase()}
    </span>
  )
}
