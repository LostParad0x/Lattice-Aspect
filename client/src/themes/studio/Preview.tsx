import { useDeferredValue, useMemo, useState } from 'react';
import { compileTheme } from '@shared/themes';
import type { Draft } from './draft';
import { SCENES } from './scenes';

/**
 * Theme Studio's preview: scenes of the real interface drawn from sample data, inside an element that carries the draft's
 * own properties (`.th-scope`: the bridge is declared for it as it is for a document, so everything inside takes the draft
 * and nothing outside does). It follows the draft a frame behind an edit (a deferred value), which keeps a slider smooth
 * on a slow machine. Nothing in a scene is live: no send, task, terminal, provider call or real issue.
 */
export function Preview({ draft, reduced }: { draft: Draft; reduced: boolean }) {
  const [sceneId, setSceneId] = useState(SCENES[0]?.id ?? 'chrome');
  const [narrow, setNarrow] = useState(false);
  const appearance = useDeferredValue(draft.appearance);
  const compiled = useMemo(() => compileTheme(appearance, { reduceTransparency: reduced }), [appearance, reduced]);
  const scene = SCENES.find((s) => s.id === sceneId) ?? SCENES[0];
  return (
    <div className="ts-preview">
      <div className="ts-preview-bar">
        <div className="seg small ts-scenes" role="tablist" aria-label="Preview scene">
          {SCENES.map((s) => <button key={s.id} type="button" role="tab" aria-selected={s.id === scene?.id} aria-pressed={s.id === scene?.id} title={s.about} onClick={() => setSceneId(s.id)}>{s.label}</button>)}
        </div>
        <div className="seg small" role="group" aria-label="Preview width">
          <button type="button" aria-pressed={!narrow} onClick={() => setNarrow(false)}>Desktop</button>
          <button type="button" aria-pressed={narrow} onClick={() => setNarrow(true)}>Narrow</button>
        </div>
      </div>
      {/* Keep scrolling and keyboard navigation on the region. Only the sample itself is inert. */}
      <div className={`ts-stage th-scope${narrow ? ' narrow' : ''}`} data-theme={compiled.kind} data-material={compiled.material} data-motif={compiled.motif} style={compiled.vars as React.CSSProperties} role="region" aria-label="Sample preview" tabIndex={0}>
        <div className="ts-stage-inner" inert>{scene?.render({ compiled, narrow })}</div>
      </div>
      <p className="ts-note">{scene?.about} Sample data: nothing here is live.</p>
    </div>
  );
}
