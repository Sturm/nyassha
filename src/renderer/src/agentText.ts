// Escape literal backslashes first so a typed "\u034f" cannot impersonate a hidden character.
// Other includes bidi controls. Also expose combining marks, unusual spaces and braille blank.
const hidden = /(?! )[\p{Default_Ignorable_Code_Point}\p{Other}\p{Mark}\p{Separator}\u2800]/gu

export function agentText(value: string): string {
  return JSON.stringify(value).replace(hidden, (char) => {
    const hex = char.codePointAt(0)!.toString(16)
    return hex.length > 4 ? '\\u{' + hex + '}' : '\\u' + hex.padStart(4, '0')
  })
}
