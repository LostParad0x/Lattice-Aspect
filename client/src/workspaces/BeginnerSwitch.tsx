import { LayoutGrid, ListMinus } from 'lucide-react';
import { setBeginner, useBeginner } from './beginner';

/**
 * The one way to see every tool, and the way back (upgrade plan 5.4). In the navigation while the beginner's view is on:
 * "Show all tools". Once it was turned off: "Fewer tools", which brings it back. A setup that never had the beginner's view
 * shows neither (Settings offers it there). Switching is a layout preference only: it sends, starts and grants nothing.
 */
export function BeginnerNavRow({ collapsed }: { collapsed: boolean }) {
  const view = useBeginner();
  if (!view) return null;
  const Icon = view.on ? LayoutGrid : ListMinus;
  const label = view.on ? 'Show all tools' : 'Fewer tools';
  const what = view.on ? 'Show every tool and the full Home. Switch back with “Fewer tools” or in Settings.' : 'Back to the simpler view, with the first screen and the tools you’ve used.';
  return (
    <nav className="ide-places" aria-label="Tools shown">
      <button className="ide-place sh-nav" data-tilt="6" onClick={() => setBeginner(!view.on)} title={collapsed ? `${label}\n${what}` : what}>
        <Icon size={16} aria-hidden />
        {collapsed ? null : <span>{label}</span>}
      </button>
    </nav>
  );
}

/** Under the shorter Panel Library: how many tools are not listed, and the way to all of them, which leaves the beginner's view. */
export function LibraryMore({ hidden }: { hidden: number }) {
  if (!hidden) return null;
  return (
    <button className="sh-lib-more" onClick={() => setBeginner(false)} title="Show every tool and the full Home. Switch back with “Fewer tools” or in Settings.">
      <LayoutGrid size={13} aria-hidden /> Leave the beginner’s view <span>{hidden} more tools</span>
    </button>
  );
}
