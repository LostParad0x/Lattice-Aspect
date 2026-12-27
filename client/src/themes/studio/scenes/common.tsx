import type { ReactNode } from 'react';
import { Cpu, Gem, MousePointer2, Sparkles, TerminalSquare, Zap } from 'lucide-react';
import { identity, RUNTIME_NAME } from '@shared/identity';
import type { Backend } from '@shared/unified';
import type { Scene } from './types';

/**
 * What every scene shares (Theme Studio, 2026-11-20): the scene's root with its "Sample data" caption, a small heading for
 * each stretch, and copies of two marks whose real components live in modules that read stores. Nothing here reads,
 * sends or starts anything; the copies keep the real markup (element, class names) so the app's own rules style them.
 */

export function SceneRoot({ id, label, narrow, children }: { id: Scene['id']; label: string; narrow: boolean; children: ReactNode }) {
  return (
    <section className={`ths-scene ths-${id}${narrow ? ' ths-narrow' : ''}`} aria-label={`${label} (sample data)`}>
      <p className="ths-sample faint">Sample data · nothing here is real or live</p>
      {children}
    </section>
  );
}

/** A labelled stretch of a scene: the label says which part of the app it is and which state it shows. */
export function Part({ title, className, children }: { title: string; className?: string; children: ReactNode }) {
  return (
    <div className={`ths-part${className ? ` ${className}` : ''}`}>
      <p className="ths-part-title faint">{title}</p>
      {children}
    </div>
  );
}

/** A copy of agents/AgentsView.tsx ProviderMark (that module reads the stores): the provider's mark in its own class. */
export function ProviderMark({ p, size = 14 }: { p: Backend; size?: number }) {
  return (
    <span className={`ag-mark p-${p}`} role="img" aria-label={RUNTIME_NAME[p]} title={RUNTIME_NAME[p]}>
      {p === 'claude' ? <Sparkles size={size} /> : p === 'antigravity' ? <Gem size={size} /> : p === 'grok' ? <Zap size={size} /> : p === 'cursor' ? <MousePointer2 size={size} /> : p === 'local' ? <Cpu size={size} /> : <TerminalSquare size={size} />}
    </span>
  );
}

export type SampleTone = 'busy' | 'tools' | 'waits' | 'idle' | 'off' | 'bad';

/**
 * The agent's orb, still. The real one (components/AgentOrb.tsx) is a canvas animated every frame, which a scene cannot
 * run; this keeps its element class and size and paints a resting glow in the agent's identity hue (amber while it waits
 * for you, as the real orb does). Identity colour, not the theme's: the hue comes from shared/identity.ts.
 */
export function StillOrb({ slot, tone, size }: { slot: number; tone: SampleTone; size: number }) {
  const hue = tone === 'waits' ? 'var(--warn)' : identity(slot).color;
  return <span className={`fr-orb t-${tone}`} aria-hidden style={{ display: 'block', flex: 'none', width: size, height: size, borderRadius: '50%', background: `radial-gradient(circle at 42% 38%, ${hue} 0%, transparent 68%)`, opacity: tone === 'idle' ? 0.6 : 1 }} />;
}
