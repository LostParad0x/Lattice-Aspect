export const CONTEXT_LIMITS = { instructionsBytes: 8000, resourceBytes: 8000, resourceTotalBytes: 24000, textBytes: 48000, snapshotBytes: 96000 };

export function utf8Prefix(text: string, limit: number): string {
  const bytes = Buffer.from(text.slice(0, limit));
  if (bytes.length <= limit) return text.slice(0, limit);
  let end = limit;
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString('utf8');
}
