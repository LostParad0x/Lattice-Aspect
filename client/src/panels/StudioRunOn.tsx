import type { RunPlace } from '@shared/local-media-studio';

/**
 * "Run on" (2026-12-22, docs/SHARED-COMPUTE.md): where Creative Studio makes the next picture or video. Shown only when there
 * is somewhere besides this PC. Choosing sends and starts nothing; a place that can't be used now can still be chosen, and the
 * Studio then says why.
 */
const KEY = 'agentic-os.studio.on';
export const PLACE_ID = /^(?:away|shared)-[a-f0-9]{8}$/;
/** Said when the place chosen before can't be found, since This PC is chosen then. */
export const AWAY_GONE = 'The computer you chose isn’t connected now, so This PC is chosen. Choose it again under Run on when it is back.';
export function savedPlace(): string {
  try { const v = globalThis.localStorage?.getItem(KEY); return v && PLACE_ID.test(v) ? v : 'pc'; } catch { return 'pc'; }
}
export function savePlace(id: string): void {
  try { if (id === 'pc') globalThis.localStorage?.removeItem(KEY); else globalThis.localStorage?.setItem(KEY, id); } catch { /* kept for this view only */ }
}

export function RunOn({ places, on, onPick }: { places: readonly RunPlace[]; on: string; onPick?: (id: string) => void }) {
  if (places.length < 2) return null;
  return (
    <div className="cs-run-on" role="radiogroup" aria-label="Run on">
      <span className="cs-ctl-cap">Run on</span>
      <span className="cs-chips">
        {places.map((p) => (
          <button key={p.id} type="button" role="radio" aria-checked={p.id === on} className={p.id === on ? 'cs-chip on' : 'cs-chip'} title={p.note} onClick={() => onPick?.(p.id)}>
            <span>{p.label}</span>
            {p.busy ? <small>Making one now</small> : !p.ready ? <small>Not ready</small> : p.note ? <small>{p.note}</small> : null}
          </button>
        ))}
      </span>
    </div>
  );
}
