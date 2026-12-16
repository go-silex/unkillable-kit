import { useEffect, useRef } from 'react'
import { useLocale } from '../../lib/locale'
import { surfacesCopy } from '../../messages/surfaces-catalog'
import { Section } from './section'

export function Surfaces() {
  const { locale } = useLocale()
  const container = useRef<HTMLDivElement>(null)

  useEffect(() => {
    let active = true
    void import('virtual:design-gallery').then(({ mountDesignGallery }) => {
      if (active && container.current) mountDesignGallery(container.current)
    })
    return () => {
      active = false
    }
  }, [])

  return (
    <Section
      id="surfaces"
      title={surfacesCopy[locale].title}
      description={surfacesCopy[locale].description}
    >
      <div ref={container} />
    </Section>
  )
}
