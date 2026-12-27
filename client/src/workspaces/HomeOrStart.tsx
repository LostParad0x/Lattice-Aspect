import { Home } from './Home';
import { StartHere } from './StartHere';
import { useBeginner } from './beginner';

/**
 * What the dock shows when no workspace is open: the beginner's first screen while the beginner's view is on (upgrade plan
 * 5.4), Home otherwise. A setup with no beginner preference, as every setup from before, gets Home exactly as it was.
 */
export function HomeOrStart({ first, onOpenSetup }: { first: boolean; onOpenSetup: (step?: 'tools') => void }) {
  return useBeginner()?.on ? <StartHere onOpenSetup={onOpenSetup} /> : <Home first={first} />;
}
