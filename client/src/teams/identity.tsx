import type { CSSProperties } from 'react';
import type { Backend } from '@shared/unified';
import { identity, runtimeOption, type IdentityShape } from '@shared/identity';
import './identity.css';

/**
 * One agent's identity, the same everywhere (shared/identity.ts): a mark in its hue and shape, its @handle in ordinary
 * text colour, its role and its provider. Colour is never the only cue: the shape and the handle always come with it.
 */
const PATH: Record<IdentityShape, string> = {
  circle: 'M5 0.8a4.2 4.2 0 1 0 0.001 0z',
  diamond: 'M5 0.4 9.6 5 5 9.6 0.4 5z',
  square: 'M1.2 1.2h7.6v7.6H1.2z',
  triangle: 'M5 0.7 9.5 8.9H0.5z',
  hexagon: 'M2.5 0.9h5L9.8 5 7.5 9.1h-5L0.2 5z',
  pentagon: 'M5 0.5 9.6 3.9 7.8 9.4H2.2L0.4 3.9z',
  star: 'M5 0.2 6.4 3.6 9.8 5 6.4 6.4 5 9.8 3.6 6.4 0.2 5 3.6 3.6z',
  cross: 'M3.5 0.6h3v2.9h2.9v3H6.5v2.9h-3V6.5H0.6v-3h2.9z',
};
const PROVIDER: Record<Backend, string> = { claude: 'Claude', codex: 'Codex', antigravity: 'Gemini', grok: 'Grok', cursor: 'Cursor (removed)', opencode: 'OpenCode', local: 'Local' };

/** CSS variables for an element tinted by one agent: --ident (its hue) and a faint wash and rule of it. */
/** The runtimes a form offers, as <option>s. */
export function RuntimeOptions({ providers }: { providers: readonly Backend[] }) {
  return <>{providers.map(p => <option key={p} value={p}>{runtimeOption(p)}</option>)}</>;
}

export function identStyle(slot: number | undefined): CSSProperties {
  const c = identity(slot).color, n = parseInt(c.slice(1), 16), rgb = `${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}`;
  return { ['--ident' as string]: c, ['--ident-wash' as string]: `rgba(${rgb}, 0.07)`, ['--ident-line' as string]: `rgba(${rgb}, 0.55)` } as CSSProperties;
}

export function AgentMark({ slot, size = 10, label }: { slot: number | undefined; size?: number; label?: string }) {
  const id = identity(slot);
  return <svg className={`agent-mark${id.ring ? ' ring' : ''}`} data-ident={id.slot} width={size} height={size} viewBox="0 0 10 10" role={label ? 'img' : undefined} aria-label={label} aria-hidden={label ? undefined : true}>
    {label ? <title>{label}</title> : null}
    <path d={PATH[id.shape]} fill={id.ring ? 'none' : id.color} stroke={id.color} strokeWidth={id.ring ? 1.3 : 0.6} strokeLinejoin="round" />
  </svg>;
}

export function ProviderTag({ provider, title }: { provider: Backend; title?: string }) {
  return <span className={`agent-provider p-${provider}`} title={title}><i aria-hidden />{PROVIDER[provider]}</span>;
}

/** @handle with its mark, then (optionally) its role and provider. The handle itself stays in text colour. */
/** name: shown instead of the @handle (a conversation names agents by callsign); the handle stays in the tooltip. */
export function AgentLabel({ handle, slot, role, provider, model, effort, compact, name }: { handle: string; slot: number | undefined; role?: string; provider?: Backend; model?: string; effort?: string; compact?: boolean; name?: string }) {
  const tuning = model ? `${model}${effort ? ` · ${effort} reasoning` : ''}` : undefined;
  return <span className={`agent-label${compact ? ' compact' : ''}`} style={identStyle(slot)} title={`${name ? `${name} · ` : ''}@${handle}${role ? ` · ${role}` : ''}${provider ? ` · ${PROVIDER[provider]}` : ''}${tuning ? ` · ${tuning}` : ''} · ${identity(slot).name}`}>
    <AgentMark slot={slot} />
    <strong className="agent-handle">{name ?? `@${handle}`}</strong>
    {role && !compact ? <span className="agent-role">{role}</span> : null}
    {provider && !compact ? <ProviderTag provider={provider} /> : null}
  </span>;
}
