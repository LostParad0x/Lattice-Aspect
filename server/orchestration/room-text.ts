import path from 'node:path';
import { isInside } from '../lib/paths.js';
import { ROOM_SLOTS, type RoomParticipant } from '../../shared/rooms.js';

/** Shared by rooms and teams: quoting, participant names and folder comparisons. */
const NAMES: Record<string, string> = { claude: 'Claude', codex: 'Codex' };
export const samePath = (a: string, b: string) => path.resolve(a).replace(/[\\/]+$/, '').toLowerCase() === path.resolve(b).replace(/[\\/]+$/, '').toLowerCase();
export const overlaps = (a: string, b: string) => isInside(path.resolve(a), path.resolve(b)) || isInside(path.resolve(b), path.resolve(a));
/** Every physical line of quoted text starts with "> ": a participant cannot write a frame line, author or request. */
export const quote = (text: string) => text.replace(/\r\n|\r|\u2028|\u2029|\u0085/g, '\n').split('\n').map(line => `> ${line}`).join('\n');
const legacy = (p: Pick<RoomParticipant, 'id' | 'handle'>) => (ROOM_SLOTS as string[]).includes(p.id) && p.id === p.handle;
/** How a participant is named in framing and replies: schema 1 participants keep "Claude"/"Codex". */
export const nameOf = (p: Pick<RoomParticipant, 'id' | 'handle'>) => legacy(p) ? NAMES[p.id]! : `@${p.handle}`;
export const clip = (text: string, max: number) => text.length > max ? `${text.slice(0, Math.max(0, max - 1))}…` : text;
