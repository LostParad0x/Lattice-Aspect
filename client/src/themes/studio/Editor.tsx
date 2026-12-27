import { useEffect, useMemo, useRef, useState } from 'react';
import { RotateCcw, Search, TriangleAlert, Check, Wand2 } from 'lucide-react';
import { FONTS, MOTIFS, TOKENS, TOKEN_GROUPS, parseColor, themeFindings, toHex, tokenProblem, type Finding, type FontId, type ThemeGradient, type ThemeKind, type ThemeValue, type ThemeAppearance, type TokenGroup, type TokenSpec } from '@shared/themes';
import { clearValue, repairFor, resetGroup, resetValue, setGradient, setKind, setMotif, setValue, tokenStates, type Draft, type TokenState } from './draft';

/**
 * Theme Studio's editor: grouped controls for what a theme sets, a search over every token, and what is hard to read.
 * Every control shows its value, whether the theme sets it or it follows the others ("Auto"), and a reset to the base the
 * draft started from. An edit changes the draft only: nothing here saves, applies or sends anything.
 */
export interface EditorProps {
  draft: Draft;
  /** Applies a change to the draft. `gesture` groups a drag's edits into one undo step; `end` closes the gesture. */
  change: (fn: (d: Draft) => Draft) => void;
  endGesture: () => void;
  reduced: boolean;
}

const MOTIF_LABEL: Record<string, string> = { signal: 'Signal traces', constellation: 'Constellation', ember: 'Ember', none: 'None' };
const BASIC_KEYS: Record<TokenGroup, true> = { surfaces: true, accent: true, material: true, shape: true, type: true, status: true, code: true, terminal: true };
let gestureSeq = 0;

/** One gesture id per drag of one control: created on the first input of a press, dropped when the press ends. */
function useGesture(end: () => void) {
  const id = useRef<string | undefined>(undefined);
  return {
    current: () => (id.current ??= `g${++gestureSeq}`),
    done: () => {
      if (id.current) { id.current = undefined; end(); }
    },
  };
}

function ColorControl({ spec, value, onChange, onDone }: { spec: TokenSpec; value: string; onChange: (v: string) => void; onDone: () => void }) {
  const c = parseColor(value) ?? { r: 0, g: 0, b: 0, a: 1 };
  const solid = toHex({ ...c, a: 1 });
  const [text, setText] = useState(value);
  const [bad, setBad] = useState(false);
  useEffect(() => { setText(value); setBad(false); }, [value]);
  const commit = (raw: string) => {
    const v = raw.trim().toLowerCase();
    const hex = v.startsWith('#') ? v : `#${v}`;
    if (tokenProblem(spec, hex)) return setBad(true);
    setBad(false);
    onChange(toHex(parseColor(hex)!));
    onDone();
  };
  return (
    <span className="ts-color">
      <span className="ts-swatch" style={{ background: value }}>
        <input type="color" aria-label={`${spec.label}: pick a colour`} value={solid} onChange={(e) => onChange(toHex({ ...parseColor(e.target.value)!, a: c.a }))} onBlur={onDone} />
      </span>
      <input className={`ts-hex mono${bad ? ' bad' : ''}`} aria-label={`${spec.label}: colour as hex`} aria-invalid={bad} spellCheck={false} maxLength={9} value={text}
        onChange={(e) => { setText(e.target.value); setBad(false); }} onBlur={(e) => commit(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') commit((e.target as HTMLInputElement).value); }} />
      {spec.alpha && (
        <label className="ts-alpha" title="How solid this colour is">
          <input type="range" min={0} max={100} step={1} aria-label={`${spec.label}: opacity`} value={Math.round(c.a * 100)} onChange={(e) => onChange(toHex({ ...c, a: Number(e.target.value) / 100 }))} onPointerUp={onDone} onKeyUp={onDone} />
          <span className="mono">{Math.round(c.a * 100)}%</span>
        </label>
      )}
    </span>
  );
}

function NumberControl({ spec, value, onChange, onDone }: { spec: TokenSpec; value: number; onChange: (v: number) => void; onDone: () => void }) {
  return (
    <span className="ts-number">
      <input type="range" min={spec.min} max={spec.max} step={spec.step} aria-label={spec.label} value={value} onChange={(e) => onChange(Number(e.target.value))} onPointerUp={onDone} onKeyUp={onDone} />
      <input type="number" className="mono" min={spec.min} max={spec.max} step={spec.step} aria-label={`${spec.label}: value`} value={value}
        onChange={(e) => { const n = Number(e.target.value); if (e.target.value !== '' && Number.isFinite(n) && n >= spec.min! && n <= spec.max!) onChange(n); }} onBlur={onDone} />
      <span className="ts-unit mono">{spec.unit}</span>
    </span>
  );
}

function ChoiceControl({ spec, value, onChange }: { spec: TokenSpec; value: string; onChange: (v: string) => void }) {
  const label = (v: string) => (v in FONTS ? FONTS[v as FontId].label : v.charAt(0).toUpperCase() + v.slice(1));
  if (spec.choices!.length <= 3) {
    return (
      <span className="seg small" role="group" aria-label={spec.label}>
        {spec.choices!.map((v) => <button key={v} type="button" aria-pressed={v === value} onClick={() => onChange(v)}>{label(v)}</button>)}
      </span>
    );
  }
  return (
    <select aria-label={spec.label} value={value} onChange={(e) => onChange(e.target.value)}>
      {spec.choices!.map((v) => <option key={v} value={v}>{label(v)}</option>)}
    </select>
  );
}

function TokenRow({ spec, state, change, endGesture, showKey }: { spec: TokenSpec; state: TokenState; change: EditorProps['change']; endGesture: () => void; showKey?: boolean }) {
  const gesture = useGesture(endGesture);
  const set = (v: ThemeValue, drag: boolean) => change((d) => setValue(d, spec.key, v, drag ? gesture.current() : undefined));
  return (
    <div className={`ts-row${state.changed ? ' changed' : ''}`} data-token={spec.key}>
      <span className="ts-row-name">
        <span>{spec.label}</span>
        {showKey && <span className="ts-key mono">{spec.key}</span>}
        {spec.hint && <span className="ts-hint">{spec.hint}</span>}
      </span>
      <span className="ts-row-ctl">
        {spec.type === 'color' && <ColorControl spec={spec} value={String(state.value)} onChange={(v) => set(v, true)} onDone={gesture.done} />}
        {spec.type === 'number' && <NumberControl spec={spec} value={Number(state.value)} onChange={(v) => set(v, true)} onDone={gesture.done} />}
        {spec.type === 'choice' && <ChoiceControl spec={spec} value={String(state.value)} onChange={(v) => set(v, false)} />}
      </span>
      <span className="ts-row-state">
        {/* whether the theme sets this itself, or it follows the theme's other values */}
        {state.set
          ? <button type="button" className="ts-tag set" title="Set by this theme. Click to make it follow the theme’s other colours again." onClick={() => change((d) => clearValue(d, spec.key))}>Set</button>
          : <span className="ts-tag" title="Follows the theme’s other values until you set it.">Auto</span>}
        <button type="button" className="sw-icon-btn" disabled={!state.changed} title={state.changed ? 'Reset to the theme this draft started from' : 'Unchanged'} aria-label={`Reset ${spec.label}`} onClick={() => change((d) => resetValue(d, spec.key))}>
          <RotateCcw size={13} />
        </button>
      </span>
    </div>
  );
}

function Readability({ findings, change, appearance, reduced }: { findings: Finding[]; change: EditorProps['change']; appearance: ThemeAppearance; reduced: boolean }) {
  const failing = findings.filter((f) => !f.pass);
  const approx = findings.some((f) => f.approximate);
  // one colour per token that reads on every surface it is checked on (draft.ts repairFor); the finding's own otherwise
  const repairs = useMemo(() => {
    const out = new Map<string, string | null>();
    for (const f of failing) if (!out.has(f.token)) out.set(f.token, repairFor(appearance, f.token, { reduceTransparency: reduced }));
    return out;
  }, [findings]); // eslint-disable-line react-hooks/exhaustive-deps
  const repairOf = (f: Finding) => repairs.get(f.token) ?? f.repair;
  return (
    <section className={`ts-read${failing.length ? ' warn' : ''}`} aria-label="Readability">
      <h4 className="ts-read-head">
        {failing.length ? <TriangleAlert size={14} /> : <Check size={14} />}
        {failing.length ? `${failing.length} ${failing.length === 1 ? 'pair is' : 'pairs are'} hard to read` : 'Text and controls are readable'}
      </h4>
      {approx && <p className="ts-note">Checked against the stage colour behind the glass. A bright backdrop scene behind a see-through panel is not seen by this check.</p>}
      {failing.slice(0, 12).map((f) => (
        <div key={f.id} className="ts-finding">
          <span className="ts-finding-text">{f.label}: <b className="mono">{f.ratio.toFixed(1)}:1</b>, needs {f.need}:1</span>
          {repairOf(f)
            ? <button type="button" className="btn sm ghost" title={`Change it to ${repairOf(f)}. The colour only changes when you click this.`} onClick={() => change((d) => setValue(d, f.token, repairOf(f)!))}><Wand2 size={12} /> Use <span className="ts-chip" style={{ background: repairOf(f)! }} /> {repairOf(f)}</button>
            : <span className="ts-note">No shade of this colour reads on that surface: change the surface.</span>}
        </div>
      ))}
      {failing.length > 12 && <p className="ts-note">And {failing.length - 12} more.</p>}
    </section>
  );
}

function GradientEditor({ gradient, change, endGesture }: { gradient: ThemeGradient | undefined; change: EditorProps['change']; endGesture: () => void }) {
  const gesture = useGesture(endGesture);
  const put = (g: ThemeGradient | undefined, drag = false) => change((d) => setGradient(d, g, drag ? gesture.current() : undefined));
  if (!gradient) {
    return <div className="ts-row"><span className="ts-row-name"><span>Background gradient</span><span className="ts-hint">A soft wash of up to four colours over the app background.</span></span><span className="ts-row-ctl"><button type="button" className="btn sm ghost" onClick={() => put({ angle: 160, strength: 40, stops: [{ color: '#5b3fd0', at: 0 }, { color: '#0b0a12', at: 100 }] })}>Add a gradient</button></span><span className="ts-row-state" /></div>;
  }
  const stop = (i: number, patch: Partial<ThemeGradient['stops'][number]>, drag: boolean) => put({ ...gradient, stops: gradient.stops.map((s, n) => (n === i ? { ...s, ...patch } : s)) }, drag);
  return (
    <div className="ts-gradient">
      <div className="ts-row">
        <span className="ts-row-name"><span>Background gradient</span></span>
        <span className="ts-row-ctl ts-number">
          <input type="range" min={0} max={360} step={1} aria-label="Gradient angle" value={gradient.angle} onChange={(e) => put({ ...gradient, angle: Number(e.target.value) }, true)} onPointerUp={gesture.done} onKeyUp={gesture.done} />
          <span className="mono">{gradient.angle}°</span>
          <input type="range" min={0} max={100} step={1} aria-label="Gradient strength" value={gradient.strength} onChange={(e) => put({ ...gradient, strength: Number(e.target.value) }, true)} onPointerUp={gesture.done} onKeyUp={gesture.done} />
          <span className="mono">{gradient.strength}%</span>
        </span>
        <span className="ts-row-state"><button type="button" className="btn sm ghost" onClick={() => put(undefined)}>Remove</button></span>
      </div>
      {gradient.stops.map((s, i) => (
        <div className="ts-row" key={i}>
          <span className="ts-row-name"><span>Colour {i + 1}</span></span>
          <span className="ts-row-ctl ts-color">
            <span className="ts-swatch" style={{ background: s.color }}><input type="color" aria-label={`Gradient colour ${i + 1}`} value={toHex({ ...parseColor(s.color)!, a: 1 })} onChange={(e) => stop(i, { color: e.target.value }, true)} onBlur={gesture.done} /></span>
            <input type="range" min={0} max={100} step={1} aria-label={`Where colour ${i + 1} sits`} value={s.at} onChange={(e) => stop(i, { at: Number(e.target.value) }, true)} onPointerUp={gesture.done} onKeyUp={gesture.done} />
            <span className="mono">{s.at}%</span>
          </span>
          <span className="ts-row-state">{gradient.stops.length > 2 && <button type="button" className="btn sm ghost" onClick={() => put({ ...gradient, stops: gradient.stops.filter((_, n) => n !== i) })}>Remove</button>}</span>
        </div>
      ))}
      {gradient.stops.length < 4 && <button type="button" className="btn sm ghost ts-add-stop" onClick={() => put({ ...gradient, stops: [...gradient.stops, { color: '#202028', at: 100 }] })}>Add a colour</button>}
    </div>
  );
}

export function Editor({ draft, change, endGesture, reduced }: EditorProps) {
  const [query, setQuery] = useState('');
  const [changedOnly, setChangedOnly] = useState(false);
  const [open, setOpen] = useState<Record<string, boolean>>({ basics: true, surfaces: true, accent: true });
  const states = useMemo(() => tokenStates(draft), [draft.appearance, draft.base]); // eslint-disable-line react-hooks/exhaustive-deps
  // the readability check is the costly part of an edit: it follows the draft a moment later, never on every drag frame
  const [findings, setFindings] = useState<Finding[]>(() => themeFindings(draft.appearance, { reduceTransparency: reduced }));
  useEffect(() => {
    const t = window.setTimeout(() => setFindings(themeFindings(draft.appearance, { reduceTransparency: reduced })), 180);
    return () => window.clearTimeout(t);
  }, [draft.appearance, reduced]);

  const q = query.trim().toLowerCase();
  const searching = q.length > 0 || changedOnly;
  const matches = searching ? TOKENS.filter((t) => (!q || t.label.toLowerCase().includes(q) || t.key.toLowerCase().includes(q)) && (!changedOnly || states[t.key]!.changed)) : [];
  const changedCount = TOKENS.filter((t) => states[t.key]!.changed).length;
  const row = (t: TokenSpec, showKey = false) => <TokenRow key={t.key} spec={t} state={states[t.key]!} change={change} endGesture={endGesture} showKey={showKey} />;
  const section = (id: string, title: string, body: React.ReactNode, extra?: React.ReactNode) => (
    <details key={id} className="ts-section" open={open[id] ?? false} onToggle={(e) => { const o = (e.target as HTMLDetailsElement).open; setOpen((s) => (s[id] === o ? s : { ...s, [id]: o })); }}>
      <summary><span>{title}</span>{extra}</summary>
      {(open[id] ?? false) && <div className="ts-section-body">{body}</div>}
    </details>
  );

  return (
    <div className="ts-editor">
      <Readability findings={findings} change={change} appearance={draft.appearance} reduced={reduced} />
      <div className="ts-search">
        <Search size={13} />
        <input type="search" placeholder="Find a setting by name" aria-label="Find a setting" value={query} onChange={(e) => setQuery(e.target.value)} />
        <button type="button" className="btn sm ghost" aria-pressed={changedOnly} disabled={!changedCount && !changedOnly} title="Show only what differs from the theme this draft started from" onClick={() => setChangedOnly((v) => !v)}>{changedCount} changed</button>
      </div>
      {searching ? (
        <div className="ts-section-body" role="list" aria-label="Matching settings">
          {matches.length ? matches.map((t) => row(t, true)) : <p className="ts-note">{changedOnly && !q ? 'Nothing differs from the theme this draft started from.' : 'No setting has that name.'}</p>}
        </div>
      ) : (
        <>
          {section('basics', 'Basics', (
            <>
              <div className="ts-row">
                <span className="ts-row-name"><span>Dark or light</span><span className="ts-hint">Changing this lets the surface and text colours go and works them out again for the other kind. Undo brings them back.</span></span>
                <span className="ts-row-ctl"><span className="seg small" role="group" aria-label="Dark or light">{(['dark', 'light'] as ThemeKind[]).map((k) => <button key={k} type="button" aria-pressed={draft.appearance.kind === k} onClick={() => change((d) => setKind(d, k))}>{k === 'dark' ? 'Dark' : 'Light'}</button>)}</span></span>
                <span className="ts-row-state" />
              </div>
              <div className="ts-row">
                <span className="ts-row-name"><span>Motif</span><span className="ts-hint">The decoration behind and around panels. It shows what agents are really doing, in any colour.</span></span>
                <span className="ts-row-ctl"><select aria-label="Motif" value={draft.appearance.motif} onChange={(e) => change((d) => setMotif(d, e.target.value as (typeof MOTIFS)[number]))}>{MOTIFS.map((m) => <option key={m} value={m}>{MOTIF_LABEL[m]}</option>)}</select></span>
                <span className="ts-row-state" />
              </div>
              {row(TOKENS.find((t) => t.key === 'accent.base')!)}
              {row(TOKENS.find((t) => t.key === 'surface.stage')!)}
              {row(TOKENS.find((t) => t.key === 'surface.panel')!)}
              {row(TOKENS.find((t) => t.key === 'text.primary')!)}
            </>
          ))}
          {TOKEN_GROUPS.filter((g) => BASIC_KEYS[g.id]).map((g) => {
            const list = TOKENS.filter((t) => t.group === g.id);
            const basic = list.filter((t) => !t.advanced), more = list.filter((t) => t.advanced);
            const changed = list.filter((t) => states[t.key]!.changed).length;
            return section(g.id, g.label, (
              <>
                {basic.map((t) => row(t))}
                {g.id === 'material' && <GradientEditor gradient={draft.appearance.gradient} change={change} endGesture={endGesture} />}
                {g.id === 'material' && reduced && <p className="ts-note">Reduce transparency is on for this device, so panels are shown solid here whatever the theme says. The theme itself is unchanged.</p>}
                {more.length > 0 && (
                  <details className="ts-more">
                    <summary>Advanced ({more.length})</summary>
                    {more.map((t) => row(t, true))}
                  </details>
                )}
              </>
            ), (
              <span className="ts-section-extra">
                {changed > 0 && <span className="ts-count">{changed} changed</span>}
                {changed > 0 && <button type="button" className="btn sm ghost" onClick={(e) => { e.preventDefault(); change((d) => resetGroup(d, g.id)); }}>Reset section</button>}
              </span>
            ));
          })}
        </>
      )}
    </div>
  );
}
