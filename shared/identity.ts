/**
 * Agent identity (2026-10-10): every participant of a team or shared conversation gets one stable identity slot, chosen
 * when it joins and stored with it, so the same agent looks the same in the roster, the transcript, the task board,
 * activity, requests and the Canvas. Identity is never colour alone: each slot pairs a hue with its own shape, and the
 * @handle is always written beside it in ordinary text colour.
 *
 * The hues are deliberately restrained for the graphite/amber theme and keep clear of the amber accent, the green, amber
 * and red signals and the Claude (clay) and Codex (pearl) provider marks. Validated against the panel surface #121317
 * with the data-viz palette validator (OKLab ΔE×100, Machado 2009 CVD simulation): the first five slots pass all-pairs
 * (worst normal-vision ΔE 15.2, worst protan/deutan ΔE 9.1; every slot ≥ 5.2:1 contrast). Slots six to eight extend
 * the set for larger teams and rely on their distinct shapes; slots nine to twelve reuse the first hues as outlined
 * shapes. A slot is never generated: a team holds at most twelve participants (TEAM_LIMITS.participants).
 */
import type { Backend } from './unified.js';

export type IdentityShape = 'circle' | 'diamond' | 'square' | 'triangle' | 'hexagon' | 'pentagon' | 'star' | 'cross';

export interface IdentitySlot { slot: number; name: string; color: string; shape: IdentityShape; ring: boolean }

const HUES: Array<{ name: string; color: string }> = [
  { name: 'Teal', color: '#51cec7' },
  { name: 'Iris', color: '#a8a6fb' },
  { name: 'Rose', color: '#be7288' },
  { name: 'Moss', color: '#87962a' },
  { name: 'Steel', color: '#4696c0' },
  // 2026-10-30: #dd92db sat 9.3 from the Signal violet's light tint (#d4b8ff); this pinker tone is 12.0 from every
  // signal and accent colour with no closer pair in the set. Iris stays: no nearby tone clears both the violet and Steel.
  { name: 'Orchid', color: '#e48fb8' },
  { name: 'Jade', color: '#64aa85' },
  { name: 'Denim', color: '#5474af' },
];
const SHAPES: IdentityShape[] = ['circle', 'diamond', 'square', 'triangle', 'hexagon', 'pentagon', 'star', 'cross'];
/** Slots 9–12: the first four hues again, outlined, on shapes those hues do not use in slots 1–4. */
const RINGS: Array<{ hue: number; shape: IdentityShape }> = [{ hue: 0, shape: 'square' }, { hue: 1, shape: 'triangle' }, { hue: 2, shape: 'hexagon' }, { hue: 3, shape: 'diamond' }];

export const IDENTITY_SLOTS = 12;

export function identity(slot: number | undefined): IdentitySlot {
  const n = Number.isInteger(slot) && slot! >= 0 ? slot! % IDENTITY_SLOTS : 0;
  if (n < HUES.length) return { slot: n, name: `${HUES[n]!.name} ${SHAPES[n]}`, color: HUES[n]!.color, shape: SHAPES[n]!, ring: false };
  const r = RINGS[n - HUES.length]!;
  return { slot: n, name: `${HUES[r.hue]!.name} outlined ${r.shape}`, color: HUES[r.hue]!.color, shape: r.shape, ring: true };
}

/**
 * The next free slot for a newcomer: the lowest slot no participant has ever held here (so earlier messages of a
 * removed participant never take a newcomer's look); when all twelve were used, the lowest slot no active one holds.
 */
export function nextIdentity(all: Array<{ color?: number; removedAt?: string }>): number {
  const ever = new Set(all.map(p => p.color).filter((c): c is number => c !== undefined));
  for (let i = 0; i < IDENTITY_SLOTS; i++) if (!ever.has(i)) return i;
  const active = new Set(all.filter(p => !p.removedAt).map(p => p.color));
  for (let i = 0; i < IDENTITY_SLOTS; i++) if (!active.has(i)) return i;
  return 0;
}

/** Gives every participant without a slot one, in roster order (older data). Returns whether anything changed. */
export function assignIdentities(list: Array<{ color?: number; removedAt?: string }>): boolean {
  let changed = false;
  for (const p of list) if (p.color === undefined || !Number.isInteger(p.color) || p.color < 0 || p.color >= IDENTITY_SLOTS) { p.color = nextIdentity(list.filter(x => x !== p && x.color !== undefined)); changed = true; }
  return changed;
}

/**
 * Each runtime's crew callsign (the owner, 2026-10-25 and "In
 * the chat there name needs to be there callsign not there assignment"; crew in shared/platform.ts). In a conversation
 * an agent is named by its runtime's callsign; a second agent on the same runtime is "Orion 2", in roster order. Without
 * the crew it is named by its runtime ("Claude", "Claude 2").
 */
export const CALLSIGN: Record<Backend, string> = { claude: 'Orion', codex: 'Kepler', antigravity: 'Nebula', grok: 'Vega', cursor: 'Cursor (removed)', opencode: 'OpenCode', local: 'Local' };
/** The runtime's own name, as labels write it (Nebula runs on Gemini through the Antigravity CLI). */
export const RUNTIME_NAME: Record<Backend, string> = { claude: 'Claude', codex: 'Codex', antigravity: 'Gemini', grok: 'Grok', cursor: 'Cursor (removed)', opencode: 'OpenCode', local: 'Local' };
/**
 * Whether this install names the owner's crew: "remoteAgents" in data/config.json, told once as the owner's name is
 * (server/lib/owner.ts), by createApp in the service and from /api/health in the page. Off until told, so a shared
 * install never names a member by accident.
 */
let crew = false;
export const setCrewNames = (on: boolean): void => { crew = on; };
export const crewNames = (): boolean => crew;
/** A runtime in words: its callsign with the crew on ("Nebula"), otherwise its own name ("Gemini"). */
export const runtimeLabel = (p: Backend): string => (crew ? CALLSIGN[p] : RUNTIME_NAME[p]);
/** A runtime in a drop-down: "Claude · Orion" with the crew on, otherwise "Claude". */
export const runtimeOption = (p: Backend): string => (crew && CALLSIGN[p] !== RUNTIME_NAME[p] ? `${RUNTIME_NAME[p]} · ${CALLSIGN[p]}` : RUNTIME_NAME[p]);
/** "Claude (Orion)" with the crew on, otherwise "Claude". */
export const runtimeWithCallsign = (p: Backend): string => (crew && CALLSIGN[p] !== RUNTIME_NAME[p] ? `${RUNTIME_NAME[p]} (${CALLSIGN[p]})` : RUNTIME_NAME[p]);
export function callsigns(participants: ReadonlyArray<{ id: string; provider: Backend }>): Map<string, string> {
  const seen = new Map<string, number>(), out = new Map<string, string>();
  for (const p of participants) { const n = (seen.get(p.provider) ?? 0) + 1; seen.set(p.provider, n); out.set(p.id, n === 1 ? runtimeLabel(p.provider) : `${runtimeLabel(p.provider)} ${n}`); }
  return out;
}

