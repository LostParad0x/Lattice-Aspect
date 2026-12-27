/** What kind of file a name is, for icons and for choosing the tool that opens it (the service decides what it serves). */

/** The media types the service serves to the Media panel (server/files/service.ts MEDIA_TYPES). */
export const MEDIA_RE = /\.(png|jpe?g|gif|webp|bmp|ico|avif|svg|mp4|webm|mp3|wav|ogg|stl|3mf|pdf)$/i;
export const IMAGE_RE = /\.(png|jpe?g|gif|webp|bmp|ico|avif|svg)$/i;
export const VIDEO_RE = /\.(mp4|webm)$/i;
export const AUDIO_RE = /\.(mp3|wav|ogg)$/i;
/** Previews (2026-10-27): 3D models the Media panel draws itself, and PDFs it reads with pdf.js. */
export const MODEL_RE = /\.(stl|3mf)$/i;
export const PDF_RE = /\.pdf$/i;
const CODE_RE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|py|rs|go|cs|java|c|h|cpp|hpp|ps1|psm1|sh|bat|cmd|css|scss|html|htm|vue|svelte|sql|toml|ya?ml|xml|ini)$/i;
const DATA_RE = /\.(json|jsonc|csv|tsv|lock)$/i;
const DOC_RE = /\.(md|markdown|txt|log|rst)$/i;

export type FileKind = 'image' | 'video' | 'audio' | 'model' | 'pdf' | 'code' | 'data' | 'doc' | 'other';

export function fileKind(name: string): FileKind {
  if (IMAGE_RE.test(name)) return 'image';
  if (VIDEO_RE.test(name)) return 'video';
  if (AUDIO_RE.test(name)) return 'audio';
  if (MODEL_RE.test(name)) return 'model';
  if (PDF_RE.test(name)) return 'pdf';
  if (CODE_RE.test(name)) return 'code';
  if (DATA_RE.test(name)) return 'data';
  if (DOC_RE.test(name)) return 'doc';
  return 'other';
}

/** The panel a file opens in: Media for what the Media panel shows, the Editor for everything else. */
export const openerFor = (name: string): 'media' | 'editor' => (MEDIA_RE.test(name) ? 'media' : 'editor');

export const parentOf = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
export const baseName = (p: string) => p.split('/').pop() ?? p;
