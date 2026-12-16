import { GalleryVerticalEnd } from 'lucide-react'
import { useState } from 'react'
import { identity, identityAssetUrl } from '../identity/identity'

/** Decorative mark; the app name is rendered as text alongside it. */
export function BrandMark() {
  const [unavailable, setUnavailable] = useState(false)
  const logo = identity.assets?.logo
  return (
    <div
      className="flex size-8 shrink-0 items-center justify-center overflow-hidden rounded-md bg-primary text-primary-foreground"
      aria-hidden="true"
    >
      {logo && !unavailable ? (
        <img
          src={identityAssetUrl(logo)}
          alt=""
          className="size-full object-contain"
          onError={() => setUnavailable(true)}
        />
      ) : (
        <GalleryVerticalEnd className="size-5" />
      )}
    </div>
  )
}
