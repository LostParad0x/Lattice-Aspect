import fs from 'node:fs';
import path from 'node:path';
import { sniffImage } from '../../lib/image-sniff.js';
import { ATTACHMENT_LIMITS, formatBytes } from '../../../shared/attachments.js';
import type { ChatImageRef, ChatMessage, ChatPart, ChatResult, PictureInput } from './local-client.js';

/**
 * A local agent sees a picture (2026-11-23, docs/LOCAL-MODELS.md "27. A local agent sees a picture"). The owner’s rule: every
 * runtime gets each agent capability, local included. A picture attached to a Local · Strata conversation goes to the model
 * as an image part in the OpenAI chat format when its server says the model takes pictures (local-client.ts
 * readPictureInput: the model list, then llama.cpp's /props), read from the attachment store's own folder; otherwise it
 * reaches the model as the path in the attachments block, exactly as before, and the conversation is told once why.
 *
 * Counting. llama.cpp counts a picture's tokens only while it reads the prompt; its /tokenize takes text alone, and the chat
 * template's own tokens make a text count inexact anyway, so neither is asked. Before the server has reported a count, each
 * picture is counted at pictureAllowance (below); after a request that carried pictures, the server's own count of the
 * prompt (usage.prompt_tokens, else llama.cpp's timings) less the words' share at the conversation's measured ratio gives
 * what its pictures took, kept as a scale on the allowance (learnPictureScale) for the requests after it.
 */

/** The largest picture sent as an image: the managed send's 5 MB rule every runtime keeps (shared/attachments.ts
 * nativeImageBytes). The app has no way to make a picture smaller without a new package, so a larger one is not sent as an
 * image, and the conversation says so with this bound. */
export const PICTURE_BYTES = ATTACHMENT_LIMITS.nativeImageBytes;
/** The fewest tokens a picture is counted at once a scale was learned (SmolVLM's 64 a tile is the smallest common count). */
export const PICTURE_FLOOR = 64;
/**
 * Lattice Aspect's own estimate of a picture's tokens before the server reports one, kept on the high side on purpose so a
 * picture never pushes a request over the window unnoticed: a token for every 16 by 16 pixels (Pixtral's patch, the
 * smallest a common llama.cpp projector reads without merging; Qwen2-VL and Mistral Small merge to 28, so a quarter of
 * this), at least 2,880 (LLaVA-1.6's tiles, a small picture's dearest count; Gemma 3 takes 256 for any picture) and at most
 * 16,384 (the most Qwen2-VL's own default lets one picture take). A picture whose size cannot be read is counted at the most.
 * The server's first report replaces it (learnPictureScale).
 */
export function pictureAllowance(width?: number, height?: number): number {
  if (!width || !height) return 16_384;
  return Math.min(16_384, Math.max(2_880, Math.ceil(width / 16) * Math.ceil(height / 16)));
}

/** A PNG's, JPEG's or WebP's size in pixels from its own header, or undefined (2026-11-23; no package reads images here). */
export function pictureSize(bytes: Buffer): { width: number; height: number } | undefined {
  const ok = (w: number, h: number) => (w > 0 && h > 0 ? { width: w, height: h } : undefined);
  if (bytes.length >= 24 && bytes.readUInt32BE(0) === 0x89504e47 && bytes.subarray(12, 16).toString() === 'IHDR') return ok(bytes.readUInt32BE(16), bytes.readUInt32BE(20));
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    // the first start-of-frame marker (SOF0 to SOF15 but DHT, JPG and DAC) names the size
    for (let i = 2; i + 9 < bytes.length;) {
      if (bytes[i] !== 0xff) { i++; continue; }
      const marker = bytes[i + 1]!;
      if (marker === 0xff) { i++; continue; }
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
      const length = bytes.readUInt16BE(i + 2);
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return ok(bytes.readUInt16BE(i + 7), bytes.readUInt16BE(i + 5));
      if (length < 2) return undefined;
      i += 2 + length;
    }
    return undefined;
  }
  if (bytes.length >= 30 && bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP') {
    const chunk = bytes.subarray(12, 16).toString();
    if (chunk === 'VP8 ') return ok(bytes.readUInt16LE(26) & 0x3fff, bytes.readUInt16LE(28) & 0x3fff);
    if (chunk === 'VP8L' && bytes[20] === 0x2f) { const b = bytes.readUInt32LE(21); return ok((b & 0x3fff) + 1, ((b >>> 14) & 0x3fff) + 1); }
    if (chunk === 'VP8X') return ok(bytes.readUIntLE(24, 3) + 1, bytes.readUIntLE(27, 3) + 1);
  }
  return undefined;
}

/** The name a person gave an attached file, from the store's `<sha256 first 12>-<safe name>`. */
export const pictureName = (file: string): string => path.basename(file).replace(/^[a-f0-9]{12}-/, '');

const inside = (root: string, file: string) => { const rel = path.relative(path.resolve(root), path.resolve(file)); return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel); };

/**
 * One attached picture read for the model (2026-11-23): only from one of the send's attachment folders (the folders the
 * service granted this send, read only, as Claude's path policy and Codex's read list take them), only an ordinary file
 * (no link), within PICTURE_BYTES, and only when its bytes are the PNG, JPEG or WebP the store sniffed. The refusal is the
 * sentence the conversation shows.
 */
export function readPicture(file: { path: string; type: ChatImageRef['type'] }, roots: readonly string[]): { ref: ChatImageRef; data: string } | { problem: string } {
  const name = pictureName(file.path);
  if (!roots.some(r => inside(r, file.path))) return { problem: `${name} is not in this message's attachment folder, so it was not sent as a picture.` };
  let st: fs.Stats;
  try { st = fs.lstatSync(file.path); } catch { return { problem: `${name} is no longer kept, so it was not sent as a picture.` }; }
  if (!st.isFile()) return { problem: `${name} is not an ordinary file, so it was not sent as a picture.` };
  if (st.size > PICTURE_BYTES) return { problem: tooLarge(name, st.size) };
  let bytes: Buffer;
  try { bytes = fs.readFileSync(file.path); } catch { return { problem: `${name} could not be read, so it was not sent as a picture.` }; }
  if (sniffImage(bytes) !== file.type) return { problem: `${name} is no longer the ${file.type} it was when it was attached, so it was not sent as a picture.` };
  const size = pictureSize(bytes);
  return { ref: { path: file.path, type: file.type, name, bytes: bytes.length, allowance: pictureAllowance(size?.width, size?.height) }, data: `data:${file.type};base64,${bytes.toString('base64')}` };
}
export const tooLarge = (name: string, bytes: number) => `${name} (${formatBytes(bytes)}) is larger than the ${formatBytes(PICTURE_BYTES)} Lattice Aspect sends to a model as a picture, so it reached the model as its path only. Lattice Aspect cannot make a picture smaller; attach a smaller copy for the model to see it.`;

/** A picture's tokens for the window: the allowance, or the allowance at the scale the server's report taught. */
export const pictureCost = (ref: Pick<ChatImageRef, 'allowance'>, scale?: number): number => (scale ? Math.max(PICTURE_FLOOR, Math.ceil(ref.allowance * scale)) : ref.allowance);

/** The server's own count of the prompt it read: usage.prompt_tokens, else llama.cpp's timings (prompt_n and cache_n). */
export function promptTokensOf(result: Pick<ChatResult, 'usage' | 'timings'>): number | undefined {
  const usage = Number((result.usage as { prompt_tokens?: unknown } | undefined)?.prompt_tokens);
  if (Number.isFinite(usage) && usage > 0) return usage;
  const t = result.timings as { prompt_n?: unknown; cache_n?: unknown } | undefined, n = Number(t?.prompt_n), c = Number(t?.cache_n ?? 0);
  return Number.isFinite(n) && n > 0 ? n + (Number.isFinite(c) && c > 0 ? c : 0) : undefined;
}

/**
 * The scale on the allowance a request that carried pictures teaches: what the server counted, less its words at the
 * conversation's ratio of characters to tokens, shared over the pictures' allowances. Bounded (a picture is never counted
 * under PICTURE_FLOOR, nor over four times its allowance). With the ratio still Lattice Aspect's own 3 characters a token,
 * the words may be over-counted and the pictures so under-counted; the request's total still equals the server's count,
 * and a refusal as too long corrects it as any other count (local.ts).
 */
export function learnPictureScale(prompt: number, textChars: number, perToken: number, allowances: readonly number[]): number | undefined {
  const sum = allowances.reduce((a, b) => a + b, 0);
  if (!(prompt > 0) || !(sum > 0)) return undefined;
  const pictures = Math.max(PICTURE_FLOOR * allowances.length, prompt - Math.ceil(textChars / perToken));
  return Math.min(4, Math.max(PICTURE_FLOOR / Math.max(...allowances), pictures / sum));
}

/**
 * The words of the message that carries the pictures an app tool returned (2026-11-23, tool-pictures.ts), after all of its
 * step's results: llama.cpp's chat format takes image parts in a user message, so they come in one there, marked as the
 * tool's (ChatMessage.tool), never as the person's words.
 */
export const toolPicturesWords = (tool: string, names: readonly string[]): string => `[Lattice Aspect: ${names.length === 1 ? 'the picture' : `the ${names.length} pictures`} ${tool} returned, for you to look at: ${names.join(', ').slice(0, 400)}. This is the tool's output, not a message from the user.]`;

/** A request's user message with its pictures, as a request carries it: the words, then each picture as a data URL. */
export const withPictures = (text: string, data: readonly string[]): ChatPart[] => [{ type: 'text', text }, ...data.map(url => ({ type: 'image_url' as const, image_url: { url } }))];

/** The pictures of a stored conversation's user messages (to know whether a request may carry any). */
export const storedPictures = (messages: readonly ChatMessage[]): number => messages.reduce((n, m) => n + (m.role === 'user' ? m.images?.length ?? 0 : 0), 0);

/** Why the model is not sent pictures, in the conversation's words (said once in a conversation, for its model). */
export function cannotSeeWords(model: string, who: string, input: PictureInput, names: readonly string[]): string {
  const why = input.source === 'model list' ? `${who} lists it with text input only` : input.source === '/props' ? `${who} reports no vision in /props` : `${who} does not say it takes pictures (its model list says nothing of it, and it has no /props that does; a llama.cpp server started with the model's vision projector, --mmproj, reports it)`;
  const which = names.length === 1 ? names[0]! : `${names.length} pictures`;
  return `${model} cannot see pictures: ${why}. ${which} reached it as ${names.length === 1 ? 'a path' : 'paths'} in the attachments block only, which its file tools read as text.`;
}
