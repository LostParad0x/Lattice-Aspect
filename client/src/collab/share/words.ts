import { SHARE_LIMITS, type ComputeJob, type TerminalAccess } from '@shared/collab/share';
import type { GuestWork, SharedWithMe } from '@shared/compute';
import type { Tone } from '../words';

/**
 * The terminals and previews tabs' words (package P3). Why a watch or a preview's connection ended, each reason 6B sends
 * (revoked, stopped, stopped-sharing, host-lost, not-allowed, unreachable); access said as what it lets the person do; and
 * the preview sentence 6B asks for: an interactive preview acts on its owner's app and is never called read-only.
 */

export const LINK_REASON_WORDS: Record<string, string> = {
  revoked: 'Its owner ended your access.',
  stopped: 'Its owner stopped sharing it.',
  'stopped-sharing': 'The project stopped syncing on one side.',
  'host-lost': 'The project’s host went out of reach.',
  'not-allowed': 'You are not allowed to see it now.',
  unreachable: 'The PC that runs it cannot be reached.',
  exit: 'The session ended on its owner’s PC.',
};
export const linkReasonWords = (reason: string | null): string => (reason ? LINK_REASON_WORDS[reason] ?? `Ended (${reason}).` : 'The connection ended.');

export function linkWords(link: { status: 'connecting' | 'live' | 'disconnected'; reason: string | null } | null): { label: string; tone: Tone; detail: string | null } {
  if (!link) return { label: 'Not open here', tone: 'idle', detail: null };
  if (link.status === 'live') return { label: 'Connected', tone: 'ok', detail: null };
  if (link.status === 'connecting') return { label: 'Connecting', tone: 'busy', detail: null };
  return { label: 'Disconnected', tone: 'warn', detail: linkReasonWords(link.reason) };
}

export const ACCESS_WORDS: Record<TerminalAccess, { label: string; about: string }> = {
  none: { label: 'No access', about: 'Cannot see it.' },
  read: { label: 'Watch', about: 'Sees its output. Cannot type.' },
  input: { label: 'Watch and type', about: 'Sees its output and may type once they take control.' },
};

export const MINE_WORDS: Record<'owner' | 'read' | 'input' | 'interact', string> = {
  owner: 'You offered it',
  read: 'You may watch',
  input: 'You may watch and type',
  interact: 'You may use it',
};

/** The words 6B asks for on an interactive preview: what the person does acts on the owner's app. */
export const previewSentence = (label: string, owner: string): string => `Interactive preview of ${label} on ${owner}’s computer. What you do here acts on their app.`;
export const PREVIEW_GRANT_ABOUT = 'Every preview is interactive: using it lets that person click, type and submit in the app as if they were at it.';
export const PREVIEW_DESKTOP_ONLY = 'Previews open in the Lattice Aspect desktop app, in a window kept apart from everything else. Open this project there to use it.';

/** A label for a share: one line of plain text within the bound. */
export function labelProblem(label: string): string | null {
  const t = label.trim();
  if (!t) return 'Give it a name the others will see.';
  if (t.length > SHARE_LIMITS.labelChars) return `A name is at most ${SHARE_LIMITS.labelChars} characters.`;
  // eslint-disable-next-line no-control-regex -- a label refuses exactly these characters
  if (/[\u0000-\u001F\u007F]/.test(t)) return 'A name is plain text on one line.';
  return null;
}
/** A port to offer: a whole number from 1 to 65535. */
export function portProblem(raw: string): string | null {
  if (!/^\d{1,5}$/.test(raw.trim())) return 'A port is a number, such as 5173.';
  const n = Number(raw.trim());
  return n >= 1 && n <= 65_535 ? null : 'A port is from 1 to 65535.';
}

/** What a computer may be used for (the Computers tab), as its owner ticks it. */
export const JOB_WORDS: Record<ComputeJob, { label: string; about: string }> = {
  text: { label: 'Text', about: 'Their agents get answers from the models running here.' },
  picture: { label: 'Pictures', about: 'They make pictures here in Creative Studio.' },
  video: { label: 'Video', about: 'They make video here. One can take the graphics card for a long time.' },
};
export const SHARED_STATE_WORDS: Record<SharedWithMe['state'], { label: string; tone: Tone }> = {
  reading: { label: 'Looking…', tone: 'busy' }, ready: { label: 'Available', tone: 'ok' }, away: { label: 'Can’t be reached', tone: 'warn' },
};
/** "a", "a and b", "a, b and c" */
export const listWords = (a: readonly string[]): string => (a.length < 2 ? a[0] ?? '' : `${a.slice(0, -1).join(', ')} and ${a.at(-1)}`);
export const madeFor = (w: Pick<GuestWork, 'kind'>): string => (w.kind === 'text' ? 'Answering' : w.kind === 'video' ? 'A video' : 'A picture');
export function minutesSince(iso: string, now: number): string {
  const m = Math.floor((now - Date.parse(iso)) / 60_000);
  return !(m >= 1) ? 'since less than a minute ago' : m < 60 ? `for ${m} min` : `for ${Math.floor(m / 60)} h ${m % 60} min`;
}

/** Keys a person typed, cut into pieces the route takes (each at most SHARE_LIMITS.inputChars characters). */
export function inputChunks(data: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < data.length; i += SHARE_LIMITS.inputChars) out.push(data.slice(i, i + SHARE_LIMITS.inputChars));
  return out;
}
