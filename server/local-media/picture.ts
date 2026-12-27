import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { ATTACHMENT_LIMITS } from '../../shared/attachments.js';
import { coded } from '../lib/http.js';
import { sniffImage } from '../lib/image-sniff.js';
import { isInside, realpathLenient } from '../lib/paths.js';
import { loopback } from './generate.js';

export const PICTURE_FOLDER = 'studio-inputs';
const limit = ATTACHMENT_LIMITS.nativeImageBytes;
const tooBig = () => coded('Choose a starting picture of at most 5 MB.', 'TOO_LARGE');

function pictureBytes(bytes: Buffer) {
  if (bytes.length > limit) throw tooBig();
  const type = sniffImage(bytes);
  if (!type) throw coded('Choose a PNG, JPEG or WebP picture.', 'BAD_REQUEST');
  const hash = createHash('sha256').update(bytes).digest('hex');
  const name = hash + '.' + (type === 'image/jpeg' ? 'jpg' : type.slice(6));
  return { bytes, type, name };
}

export type PictureBytes = ReturnType<typeof pictureBytes>;

export function pickedPicture(encoded: unknown): PictureBytes {
  if (typeof encoded !== 'string') throw coded('Choose a picture file.', 'BAD_REQUEST');
  if (encoded.length > Math.ceil(limit / 3) * 4) throw tooBig();
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.toString('base64') !== encoded) throw coded('The starting picture could not be read.', 'BAD_REQUEST');
  return pictureBytes(bytes);
}

/** Each caller supplies the owning folder from the service, never from a tool argument. Read at most the checked size. */
export function readPicture(folder: string, file: string): PictureBytes {
  if (!isInside(folder, file)) throw coded('The starting picture is outside its folder.', 'NOT_FOUND');
  const expected = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!expected?.isFile() || path.relative(path.resolve(file), fs.realpathSync.native(file)) !== '') throw coded('The starting picture is missing or reached through a link.', 'NOT_FOUND');
  const fd = fs.openSync(file, 'r');
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.dev !== expected.dev || stat.ino !== expected.ino) throw coded('The starting picture changed before it could be read.', 'CONFLICT');
    if (stat.size > limit) throw tooBig();
    const bytes = Buffer.alloc(stat.size);
    if (fs.readSync(fd, bytes, 0, stat.size, 0) !== stat.size) throw coded('The starting picture changed while it was being read.', 'CONFLICT');
    return pictureBytes(bytes);
  } finally { fs.closeSync(fd); }
}

/** A starting picture sent to another computer is kept here too, where a result made here has it, for Use again. */
export function keepPicture(root: string, picture: PictureBytes): void {
  const folder = path.join(root, 'input', PICTURE_FOLDER), file = path.join(folder, picture.name);
  if (fs.existsSync(file)) return;
  fs.mkdirSync(folder, { recursive: true }); fs.writeFileSync(`${file}.part`, picture.bytes); fs.renameSync(`${file}.part`, file);
}

export async function uploadPicture(port: number, picture: PictureBytes, inputRoot: string): Promise<string> {
  const target = path.join(inputRoot, PICTURE_FOLDER, picture.name);
  if (path.relative(target, realpathLenient(target)) !== '') throw coded('The ComfyUI input folder or file is reached through a link.', 'CONFLICT');
  const form = new FormData();
  form.set('image', new Blob([new Uint8Array(picture.bytes)], { type: picture.type }), picture.name);
  form.set('type', 'input');
  form.set('subfolder', PICTURE_FOLDER);
  const r = await loopback(port, '/upload/image', 'POST', form, 20_000, 4096);
  if ('error' in r || r.status !== 200) throw coded('ComfyUI did not accept the starting picture: ' + ('error' in r ? r.error : 'HTTP ' + r.status), 'CONFLICT');
  const saved = r.json as { type?: unknown; name?: unknown; subfolder?: unknown } | undefined;
  if (saved?.type !== 'input' || saved.subfolder !== PICTURE_FOLDER || saved.name !== picture.name) throw coded('ComfyUI returned a different input file than the one sent.', 'CONFLICT');
  return PICTURE_FOLDER + '/' + picture.name;
}
