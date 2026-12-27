import { useId } from 'react';
import type { AgentProvider } from '@shared/types';
import { providerName } from '../agents/capability';

/**
 * The concept's agent avatars (2026-10-08): a lit sphere in the provider's colour with its mark, Claude a white
 * starburst on violet, Codex an outlined cube on blue. Drawn here, not the providers' own logos. Provider identity (Theme
 * Studio, 2026-11-20, docs/THEMES.md): a theme never rewrites these colours, the marks' white included.
 */
export function ProviderAvatar({ provider, size = 34, state }: { provider: AgentProvider; size?: number; state?: string }) {
  const id = `pa${useId().replace(/[^a-zA-Z0-9]/g, '')}`;
  const claude = provider === 'claude';
  const rays = Array.from({ length: 12 }, (_, i) => {
    const a = (i / 12) * Math.PI * 2;
    const r1 = i % 2 ? 4.2 : 3.2;
    const r2 = i % 2 ? 10.5 : 12.5;
    return `M${(20 + Math.cos(a) * r1).toFixed(2)} ${(20 + Math.sin(a) * r1).toFixed(2)}L${(20 + Math.cos(a) * r2).toFixed(2)} ${(20 + Math.sin(a) * r2).toFixed(2)}`;
  }).join('');
  return (
    <span className={`pav p-${provider} ${state ? `s-${state}` : ''}`} style={{ width: size, height: size }} role="img" aria-label={providerName(provider)}>
      <svg viewBox="0 0 40 40" width={size} height={size} aria-hidden>
        <defs>
          <radialGradient id={`${id}b`} cx="38%" cy="32%" r="75%">
            {/* the theme can recolour the sphere (the spatial workspace does); these are the fallback colours */}
            <stop offset="0" style={{ stopColor: claude ? 'var(--pa-claude-0, #a783ff)' : 'var(--pa-codex-0, #4fa6ff)' }} />
            <stop offset="0.55" style={{ stopColor: claude ? 'var(--pa-claude-1, #5a24c8)' : 'var(--pa-codex-1, #0d55c9)' }} />
            <stop offset="1" style={{ stopColor: claude ? 'var(--pa-claude-2, #1c0a4d)' : 'var(--pa-codex-2, #05204f)' }} />
          </radialGradient>
          <radialGradient id={`${id}g`} cx="50%" cy="50%" r="50%">
            <stop offset="0" stopColor="#ffffff" stopOpacity="0.95" />
            <stop offset="0.35" stopOpacity="0.55" style={{ stopColor: claude ? 'var(--pa-claude-shine, #e7dcff)' : 'var(--pa-codex-shine, #d6ecff)' }} />
            <stop offset="1" stopColor="#ffffff" stopOpacity="0" />
          </radialGradient>
        </defs>
        <circle cx="20" cy="20" r="19" fill={`url(#${id}b)`} />
        <circle cx="20" cy="20" r="18.4" fill="none" strokeWidth="0.8" style={{ stroke: claude ? 'var(--pa-claude-ring, rgba(214,196,255,0.55))' : 'var(--pa-codex-ring, rgba(150,205,255,0.55))' }} />
        {claude ? (
          <>
            <circle cx="20" cy="20" r="9" fill={`url(#${id}g)`} />
            <path d={rays} stroke="#ffffff" strokeWidth="1.7" strokeLinecap="round" />
            <circle cx="20" cy="20" r="2.4" fill="#ffffff" />
          </>
        ) : (
          <g fill="none" stroke="#ffffff" strokeWidth="1.6" strokeLinejoin="round">
            <path d="M20 10.5 28.5 15.2 28.5 24.8 20 29.5 11.5 24.8 11.5 15.2Z" />
            <path d="M11.5 15.2 20 20 28.5 15.2M20 20V29.5" />
          </g>
        )}
      </svg>
    </span>
  );
}
