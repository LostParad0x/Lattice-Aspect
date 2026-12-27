/** The meaningful end of a folder path for a narrow line (the full path goes in the title): "…\worktrees\calc-1a2b3c\8993adca-alpha". */
export function tailPath(p: string | undefined, keep = 3): string {
  if (!p) return '';
  const sep = p.includes('\\') ? '\\' : '/', parts = p.split(/[\\/]/).filter(Boolean);
  return p.length <= 48 || parts.length <= keep + 1 ? p : `…${sep}${parts.slice(-keep).join(sep)}`;
}
