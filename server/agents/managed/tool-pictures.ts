import fs from 'node:fs';
import path from 'node:path';
import { sniffImage } from '../../lib/image-sniff.js';
import { ATTACHMENT_LIMITS, formatBytes } from '../../../shared/attachments.js';
import type { ToolPicture } from './contract.js';
import { PICTURE_BYTES, pictureSize } from './local-pictures.js';

/**
 * A picture an app tool returns reaches the agent that called it as a picture (2026-11-23, list 2;
 * docs/AGENT-OPERATIONS.md, "A picture a tool returns"). Until then every app tool returned text to every runtime, so an
 * agent that made a picture with Creative Studio (media_result) got its path and could not look at it.
 *
 * A tool reads its picture here (readToolPicture): only from the folder the app itself names for it, only an ordinary file
 * (no link), within the 5 MB every runtime takes a picture at (the managed send's and attachments' bound), only a PNG, JPEG
 * or WebP by its bytes, and at most four in one result (the attachments' count). The result keeps its words; each runtime
 * gets the pictures the way it takes them (pictureContent below for MCP and Claude Code, codexImageItems for Codex,
 * local.ts for Local · Strata), and a plain line where it cannot. A result with no picture is exactly what it was.
 */

export const TOOL_PICTURE_BYTES = PICTURE_BYTES;
export const TOOL_PICTURES_MAX = ATTACHMENT_LIMITS.nativeImages;
/** The key a local tool's answer carries its pictures under (agent-tools-common.ts localTool); never written as JSON. */
export const TOOL_PICTURES = Symbol('lattice-tool-pictures');

const inside = (root: string, file: string) => { const rel = path.relative(path.resolve(root), path.resolve(file)); return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel); };

/** One picture a tool returns, read from inside `root`, or why it is not attached (the sentence the result gives). */
export function readToolPicture(file: string, root: string, name = path.basename(file)): ToolPicture | { problem: string } {
  if (!path.isAbsolute(file) || !path.isAbsolute(root) || !inside(root, file)) return { problem: `${name} is not in the folder its tool reads from, so it is not attached as a picture.` };
  let st: fs.Stats;
  try { st = fs.lstatSync(file); } catch { return { problem: `${name} is not there now, so it is not attached as a picture.` }; }
  if (!st.isFile()) return { problem: `${name} is not an ordinary file, so it is not attached as a picture.` };
  if (st.size > TOOL_PICTURE_BYTES) return { problem: `${name} (${formatBytes(st.size)}) is larger than the ${formatBytes(TOOL_PICTURE_BYTES)} Lattice Aspect hands an agent as a picture, so it is not attached.` };
  let bytes: Buffer;
  try { bytes = fs.readFileSync(file); } catch { return { problem: `${name} could not be read, so it is not attached as a picture.` }; }
  const mimeType = sniffImage(bytes);
  if (!mimeType) return { problem: `${name} is not a PNG, JPEG or WebP picture by its bytes, so it is not attached.` };
  const size = pictureSize(bytes);
  return { name, mimeType, data: bytes.toString('base64'), bytes: bytes.length, ...(size ? { width: size.width, height: size.height } : {}), file: { path: file, root } };
}

/** The pictures as MCP image content items (Claude Code's in-process tools and the tool bridge): base64 and the type, no path. */
export const pictureContent = (pictures: readonly ToolPicture[] | undefined): Array<{ type: 'image'; data: string; mimeType: string }> => (pictures ?? []).map(p => ({ type: 'image' as const, data: p.data, mimeType: p.mimeType }));

/** The pictures as Codex's dynamic tool output items (its app-server protocol, DynamicToolCallOutputContentItem): data URLs. */
export const codexImageItems = (pictures: readonly ToolPicture[] | undefined): Array<{ type: 'inputImage'; imageUrl: string }> => (pictures ?? []).map(p => ({ type: 'inputImage' as const, imageUrl: `data:${p.mimeType};base64,${p.data}` }));

/** The line an agent is given in place of its pictures where its runtime or model cannot take one. */
export function notShownLine(pictures: readonly ToolPicture[], why: string): string {
  const which = pictures.length === 1 ? `The picture ${pictures[0]!.name}` : `The ${pictures.length} pictures (${pictures.map(p => p.name).join(', ')})`;
  return `[Lattice Aspect: ${which} this result returned ${pictures.length === 1 ? 'is' : 'are'} not shown to you: ${why}]`;
}
