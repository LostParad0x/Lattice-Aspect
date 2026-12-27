/** Small helpers the everyday tools share (kept apart so a tool does not load another tool's code). */

export function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(1)} GB`;
}

export async function copyText(text: string, toast: (t: string, k?: 'info' | 'ok' | 'warn' | 'danger') => void): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    toast('Copied', 'ok');
  } catch {
    toast('The clipboard is not available here.', 'warn');
  }
}
