/**
 * The result of an agent's media run in its conversation (2026-11-23; shared/local-agent-tools.ts, docs/LOCAL-MEDIA.md "For
 * agents"). Kept apart, with no imports, so the conversation's page reads it without the tools' inputs.
 */

/**
 * A picture or a video an agent's media_result found done (2026-11-23): written once by the service into the agent's
 * conversation (ManagedSessions.noteMedia, a `state` event's `aosMedia`, which no runtime's event can carry), and drawn there
 * as the result's card, each file read through Creative Studio's own file route by the run id and the file's place.
 */
export interface MediaNote {
  runId: string;
  recipe: string;
  recipeName: string;
  kind: 'image' | 'video';
  prompt: string;
  seconds?: number;
  files: Array<{ index: number; kind: 'image' | 'video'; filename: string; path?: string }>;
}

/** The media note an event carries, read field by field, or undefined. */
export function mediaNoteOf(detail: unknown): MediaNote | undefined {
  const m = detail && typeof detail === 'object' ? (detail as { aosMedia?: unknown }).aosMedia : undefined;
  if (!m || typeof m !== 'object') return undefined;
  const v = m as Record<string, unknown>;
  if (typeof v.runId !== 'string' || !/^[a-f0-9]{8}$/.test(v.runId) || typeof v.recipeName !== 'string' || (v.kind !== 'image' && v.kind !== 'video') || !Array.isArray(v.files)) return undefined;
  const files = v.files.flatMap((f) => {
    const x = (f && typeof f === 'object' ? f : {}) as Record<string, unknown>;
    return Number.isInteger(x.index) && (x.index as number) >= 0 && (x.index as number) < 1000 && (x.kind === 'image' || x.kind === 'video') && typeof x.filename === 'string'
      ? [{ index: x.index as number, kind: x.kind as 'image' | 'video', filename: x.filename.slice(0, 260), ...(typeof x.path === 'string' ? { path: x.path.slice(0, 1000) } : {}) }] : [];
  }).slice(0, 8);
  return { runId: v.runId, recipe: typeof v.recipe === 'string' ? v.recipe : '', recipeName: v.recipeName.slice(0, 200), kind: v.kind, prompt: typeof v.prompt === 'string' ? v.prompt.slice(0, 6000) : '', ...(typeof v.seconds === 'number' ? { seconds: v.seconds } : {}), files };
}

/** A file of a Creative Studio result, through the service (studio.ts file route). */
export const mediaFileUrl = (runId: string, index: number): string => `/api/local-media/studio/results/${encodeURIComponent(runId)}/file?i=${index}`;
