/** One log line. Control characters and workflow-command markers in untrusted text stay inert. */
export function commandInert(text: string): string {
  let out = ''
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0
    if (ch === '\r') out += '\\r'
    else if (ch === '\n') out += '\\n'
    else if (code < 0x20 || code === 0x7f || code === 0x85 || code === 0x2028 || code === 0x2029) {
      out += `\\u${code.toString(16).padStart(4, '0')}`
    } else out += ch
  }
  return out.replace(/::/g, ':\\:').replace(/##\[/g, '#\\#[')
}
