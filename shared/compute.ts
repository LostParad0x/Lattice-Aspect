import type { ComputeJob } from './collab/share.js';

/**
 * What a computer someone shares offers a person it is shared with (2026-12-22, docs/SHARED-COMPUTE.md): the answer of the
 * owner's door (server/compute/door.ts) as the other person's Lattice Aspect reads it (server/compute/remote.ts). It names a
 * model, a graphics card and which of the shipped picture and video models are there; never an address, a folder or a file
 * of the owner's own. The reading side trusts none of it: every text is made one short line, every list is cut.
 *
 * No Node import: the service and the page both read this file.
 */

/** One place there that makes pictures and video. */
export interface OfferPlace {
  id: string;
  /** "PC", or the name its owner gave their other computer. */
  label: string;
  ready: boolean;
  card?: string;
  memoryMib?: number;
  note?: string;
  busy?: true;
  /** The files of the shipped models that are there, by ComfyUI's folder; absent while that is not known. */
  files?: Record<string, string[]>;
}
export interface OfferText { id: string; label: string; model: string; context?: number; images?: boolean }
export interface ComputeOffer { places: OfferPlace[]; text: OfferText[] }

/** What the owner sees of the work under way for someone. */
export interface GuestWork { id: string; personId: string; kind: ComputeJob; what: string; where: string; state: 'waiting' | 'making'; since: string }
/** One of the owner's computers, as the sheet that shares them lists it. */
export interface OwnComputer { id: string; label: string; card?: string; text: string[]; pictures: boolean }
/** Whom the owner lets use which of them: every one (also one added later), or the ones named. */
export interface ComputePerson { personId: string; jobs: ComputeJob[]; computers: 'all' | string[] }
/** A computer someone shared with this person, as their project page lists it. */
export interface SharedWithMe { computeId: string; personId: string; jobs: ComputeJob[]; state: 'reading' | 'ready' | 'away'; detail?: string; offer?: ComputeOffer }
export interface ComputeReport { computers: OwnComputer[]; people: ComputePerson[]; work: GuestWork[]; shared: SharedWithMe[] }

export const COMPUTE_LIMITS = { places: 16, text: 32, names: 256 } as const;
const ID = /^[a-z0-9][a-z0-9-]{0,39}$/, FOLDER = /^[a-z0-9_]{1,40}$/;
/** One line of text from another person's computer, at most `max` characters; '' for anything else. */
export const oneLine = (v: unknown, max: number): string => (typeof v === 'string' ? v.slice(0, max * 4).replace(/[\p{C}\p{Z}]+/gu, ' ').trim().slice(0, max) : '');
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {});
const list = (v: unknown, max: number): unknown[] => (Array.isArray(v) ? v.slice(0, max) : []);
const count = (v: unknown, max: number): number | undefined => (typeof v === 'number' && Number.isSafeInteger(v) && v > 0 && v <= max ? v : undefined);

export function readOffer(raw: unknown): ComputeOffer {
  const o = obj(raw), places: OfferPlace[] = [], text: OfferText[] = [];
  for (const x of list(o.places, COMPUTE_LIMITS.places)) {
    const p = obj(x), label = oneLine(p.label, 60), card = oneLine(p.card, 80), note = oneLine(p.note, 200), memoryMib = count(p.memoryMib, 1 << 22);
    if (typeof p.id !== 'string' || !ID.test(p.id) || !label || places.some((q) => q.id === p.id)) continue;
    const files = p.files === undefined ? undefined : Object.fromEntries(Object.entries(obj(p.files)).filter(([k]) => FOLDER.test(k)).slice(0, 24).map(([k, v]) => [k, list(v, COMPUTE_LIMITS.names).filter((n): n is string => typeof n === 'string' && /^[\w][\w .()+-]{0,199}$/.test(n))]));
    places.push({ id: p.id, label, ready: p.ready === true, ...(card ? { card } : {}), ...(memoryMib ? { memoryMib } : {}), ...(note ? { note } : {}), ...(p.busy === true ? { busy: true as const } : {}), ...(files ? { files } : {}) });
  }
  for (const x of list(o.text, COMPUTE_LIMITS.text)) {
    const t = obj(x), label = oneLine(t.label, 60), model = oneLine(t.model, 120), context = count(t.context, 1 << 28);
    if (typeof t.id !== 'string' || !ID.test(t.id) || !label || !model || text.some((q) => q.id === t.id)) continue;
    text.push({ id: t.id, label, model, ...(context ? { context } : {}), ...(typeof t.images === 'boolean' ? { images: t.images } : {}) });
  }
  return { places, text };
}

/** "Sam’s Workstation" */
export const whose = (name: string, label: string): string => `${name}’s ${label}`;
export const isSharedEndpoint = (id: string): boolean => id.startsWith('shared-');
/** Said wherever an agent's model runs on someone else's computer. */
export const sharedDisclosure = (label: string): string => `Your files stay on this PC. What this agent reads or writes in its conversation is sent to ${label}, because the model runs there. Its owner can see it.`;
/** Said beside Create, where the picture or video is made on someone else's computer. */
export const sharedPictureNote = (label: string): string => `Your description, your starting picture and the result can be seen on ${label}. They are deleted there once you have the result.`;
