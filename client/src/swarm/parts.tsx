import type { ReactNode } from 'react';
import { AgentOrb, type CrewTone } from '../components/AgentOrb';
import type { SwarmStatusKind } from './model';

/** The small pieces every Swarm screen shares (2026-12-09). Look and words only; nothing here acts. */

export type SetupStep = 'goal' | 'team' | 'rules';
const STEPS: readonly { readonly id: SetupStep; readonly label: string }[] = [
  { id: 'goal', label: '1 · Goal' }, { id: 'team', label: '2 · Team' }, { id: 'rules', label: '3 · Ground rules' },
];

export function StepHeader({ trail, step, onCrumb }: { trail: readonly string[]; step?: SetupStep; onCrumb?: () => void }) {
  const at = step ? STEPS.findIndex((s) => s.id === step) : -1;
  return (
    <div className="swm-top">
      <nav className="swm-crumbs" aria-label="Where you are">
        {onCrumb ? <button type="button" className="swm-crumb-link" onClick={onCrumb}>Swarm</button> : <span className="swm-crumb-home">Swarm</span>}
        {trail.map((t, i) => (
          <span key={i} className="swm-crumb"><span aria-hidden>/</span>{t}</span>
        ))}
      </nav>
      {step ? (
        <ol className="swm-steps" aria-label="Steps">
          {STEPS.map((s, i) => (
            <li key={s.id} className={`swm-step${i === at ? ' on' : i < at ? ' past' : ''}`} aria-current={i === at ? 'step' : undefined}>
              {s.label}{i < at ? ' ✓' : ''}
            </li>
          ))}
        </ol>
      ) : null}
    </div>
  );
}

export function Hero({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="swm-hero">
      <h1>{title}</h1>
      {children ? <p>{children}</p> : null}
    </div>
  );
}

const STATUS_TONE: Record<SwarmStatusKind, string> = {
  needs: 'warn', running: 'ok', paused: 'info', review: 'accent', done: '', stopped: '', draft: '',
};

export function StatusChip({ kind, label }: { kind: SwarmStatusKind; label: string }) {
  return <span className={`badge swm-status ${STATUS_TONE[kind]}`} data-kind={kind}>{label}</span>;
}

/** A progress track (the standard's `.sy-bar` shape) in its meaning colour. */
export function Bar({ ratio, tone = 'ok', label }: { ratio: number; tone?: 'ok' | 'accent' | 'warn'; label: string }) {
  const pct = Math.round(Math.max(0, Math.min(1, ratio)) * 100);
  return (
    <span className={`sy-bar swm-bar t-${tone}`} role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
      <i style={{ width: `${pct}%` }} />
    </span>
  );
}

/** An agent's mark: its orb in its identity hue (decoration only; its state is always written beside it). */
export function Mark({ slot, tone = 'idle', size = 28 }: { slot: number; tone?: CrewTone; size?: number }) {
  return <span className="swm-mark" aria-hidden><AgentOrb slot={slot} tone={tone} size={size} /></span>;
}

export function Notice({ tone, children }: { tone: 'warn' | 'bad' | 'ok' | 'info'; children: ReactNode }) {
  return <p className={`swm-notice t-${tone}`} role={tone === 'bad' || tone === 'warn' ? 'alert' : 'status'}>{children}</p>;
}
