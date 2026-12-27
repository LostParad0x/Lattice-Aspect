import fs from 'node:fs';

export type SniffedImage = 'image/png' | 'image/jpeg' | 'image/webp';

/**
 * PNG, JPEG and WebP by their bytes, never by a name or a claimed type (moved out of the managed send on 2026-11-07 so
 * attachments run the same checks). head: at least the first 24 bytes; tail: the last 8; size: the whole length.
 * PNG: signature, an IHDR with non-zero width and height, and IEND at the end. JPEG: SOI and EOI markers. WebP: a RIFF
 * WEBP container whose declared length is the file's.
 */
export function sniffImageParts(head: Buffer, tail: Buffer, size: number): SniffedImage | undefined {
  const png = size >= 45 && head.length >= 24 && head.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) && head.subarray(12, 16).toString() === 'IHDR' && head.readUInt32BE(16) > 0 && head.readUInt32BE(20) > 0 && tail.length >= 8 && tail.subarray(tail.length - 8, tail.length - 4).toString() === 'IEND';
  if (png) return 'image/png';
  const jpeg = size >= 4 && head[0] === 255 && head[1] === 216 && head[2] === 255 && tail.at(-2) === 255 && tail.at(-1) === 217;
  if (jpeg) return 'image/jpeg';
  const webp = size >= 12 && head.length >= 12 && head.subarray(0, 4).toString() === 'RIFF' && head.subarray(8, 12).toString() === 'WEBP' && head.readUInt32LE(4) + 8 === size;
  return webp ? 'image/webp' : undefined;
}

/** The same check over bytes already in memory. */
export function sniffImage(bytes: Buffer): SniffedImage | undefined {
  return sniffImageParts(bytes.subarray(0, 32), bytes.subarray(Math.max(0, bytes.length - 8)), bytes.length);
}

/** The same check over a file, reading only its first 32 and last 8 bytes. */
export function sniffImageFile(file: string): SniffedImage | undefined {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size, head = Buffer.alloc(Math.min(32, size)), tail = Buffer.alloc(Math.min(8, size));
    fs.readSync(fd, head, 0, head.length, 0);
    fs.readSync(fd, tail, 0, tail.length, Math.max(0, size - tail.length));
    return sniffImageParts(head, tail, size);
  } finally { fs.closeSync(fd); }
}
