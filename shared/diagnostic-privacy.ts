/** Preserve the useful part of a runtime error when it is kept in a journal or shown from an older journal. */
export function diagnosticPrivacy(text: string, home?: string): string {
  if (home) {
    const parts = home.split(/[\\/]+/).map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    text = text.replace(new RegExp(parts.join('[\\\\/]+') + '(?=[\\\\/]|$|[\\s"\'])', 'gi'), '~');
  }
  return text
    .replace(/(?:[a-z]:[\\/]+users|\/home|\/Users)[\\/]+[^\\/"'<>\r\n]+?(?=[\\/"'<>]|$)/gi, '~')
    .replace(/[\w.%+-]+@[\w.-]+\.[a-z]{2,}/gi, '[email]')
    .replace(/\borg-[a-z\d][a-z\d_-]*\b/gi, '[organization]')
    .replace(/(\b(?:org|organi[sz]ation)[_-]?id["']?\s*[:=]\s*["']?)[a-z\d_-]+/gi, '$1[organization]');
}
