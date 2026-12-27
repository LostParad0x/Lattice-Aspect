import { LatticeMark } from '../brand/LatticeMark';

/**
 * What a browser tab opened at the bare address shows (review of claude/upgrade-sec-reads, finding 8, 2026-11-10). Such a
 * tab holds no key, and since 2026-11-10 the service reads it nothing, so instead of every panel failing one plain screen
 * says what to open: the Agentic OS app, or the link the service printed when it started. main.tsx asks once, of the
 * route that hands this start's approval token to the app's own page, and mounts the workspace only when it answers.
 */
export function pageHoldsKey(status: number): boolean {
  // 403 is the service's one refusal of a page without the key; anything else (the door's pairing answer, a service that is
  // down) is the workspace's to show
  return status !== 403;
}

/**
 * Deliberately unthemed (Theme Studio, 2026-11-20): a recovery surface. It can show before any theme is known (a page with
 * no key reads nothing, the theme library included), so its fixed dark colours keep it readable on its own.
 */
export function NoKeyScreen({ origin }: { origin: string }) {
  return (
    <main style={{ minHeight: '100vh', display: 'grid', placeItems: 'center', padding: 24, background: '#0a0b0d', color: '#d7d9de', font: '15px/1.55 "Inter Variable", system-ui, sans-serif' }}>
      <div style={{ maxWidth: 520 }}>
        <LatticeMark size={56} art="full" />
        <h1 style={{ font: '600 20px/1.3 "Outfit Variable", system-ui, sans-serif', margin: '14px 0 12px', color: '#f1f2f4' }}>This tab cannot open Lattice Aspect</h1>
        <p style={{ margin: '0 0 10px' }}>Lattice Aspect answers only its own app, and a browser tab opened from the link the service printed when it started.</p>
        <p style={{ margin: 0 }}>Open the Lattice Aspect app, or that link: it starts with <code style={{ font: '13px "JetBrains Mono Variable", monospace', color: '#f1f2f4' }}>{origin}/api/page/enter</code>. A link from an earlier start no longer works.</p>
      </div>
    </main>
  );
}
