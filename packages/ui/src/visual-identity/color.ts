function linearChannel(byte: number): number {
  const channel = byte / 255
  return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
}

function relativeLuminance(r: number, g: number, b: number): number {
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

function clip(channel: number): number {
  return Math.max(0, Math.min(1, channel))
}

// Neutral values are OKLCH; custom colors are opaque sRGB hex.
function luminance(color: string): number {
  if (color.startsWith('#')) {
    const rgb = Number.parseInt(color.slice(1), 16)
    return relativeLuminance(
      linearChannel(rgb >>> 16),
      linearChannel((rgb >>> 8) & 255),
      linearChannel(rgb & 255),
    )
  }
  const match = /^oklch\(([\d.]+) ([\d.]+) ([\d.]+)\)$/.exec(color)
  if (!match) throw new Error(`Cannot calculate contrast for ${color}`)
  const l = Number(match[1]),
    c = Number(match[2]),
    h = (Number(match[3]) * Math.PI) / 180
  const a = c * Math.cos(h),
    b = c * Math.sin(h)
  const ll = (l + 0.3963377774 * a + 0.2158037573 * b) ** 3
  const mm = (l - 0.1055613458 * a - 0.0638541728 * b) ** 3
  const ss = (l - 0.0894841775 * a - 1.291485548 * b) ** 3
  const r = 4.0767416621 * ll - 3.3077115913 * mm + 0.2309699292 * ss
  const g = -1.2684380046 * ll + 2.6097574011 * mm - 0.3413193965 * ss
  const blue = -0.0041960863 * ll - 0.7034186147 * mm + 1.707614701 * ss
  return relativeLuminance(clip(r), clip(g), clip(blue))
}

export function contrast(a: string, b: string): number {
  const x = luminance(a),
    y = luminance(b)
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05)
}
