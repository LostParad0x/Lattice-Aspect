import type { ConnectedUsageReport } from '@shared/platform';
import type { UsageHistoryReport, UsageSwitchOn } from '@shared/usage-pace';
import { useConnectedUsage, useUsageHistory } from './hooks';
import { switchOnFor } from './usage-pace-view';
import { SwitchOn } from './SwitchOn';
import { SignInUsageLines } from './SignInUsage';

/**
 * The usage readings that are switched off, each with how to switch it on: the sentence, the exact text to paste or
 * the configuration key, and a copy button (upgrade plan 3.5), then the state of live usage through each tool's own
 * sign-in. They live in System, under Usage and limits. The navigation only says how many there are and opens this
 * (2026-11-10: in the installed build the instructions and their paste overran the navigation's Weekly usage block).
 */
export interface ReadingOff { id: string; name: string; s: UsageSwitchOn }

/** The providers with no current reading whose reading is switched off; a local model has no allowance and is left out. */
export function readingsOff(report: ConnectedUsageReport | undefined, history: UsageHistoryReport | undefined): ReadingOff[] {
  const out: ReadingOff[] = [];
  for (const a of report?.agents ?? []) {
    if (a.local) continue;
    const s = switchOnFor(history, a.id);
    if (s) out.push({ id: a.id, name: a.name, s });
  }
  return out;
}

/** What the navigation says about them: one line, or nothing when none is off. */
export const readingsOffLine = (count: number): string | undefined => (count > 0 ? `${count} reading${count === 1 ? ' is' : 's are'} off · how to switch on` : undefined);

export function ReadingsOff({ visible = true }: { visible?: boolean }) {
  const { data } = useConnectedUsage(visible);
  const { data: history } = useUsageHistory(visible);
  return <ReadingsOffView off={readingsOff(data, history)} />;
}

export function ReadingsOffView({ off }: { off: ReadingOff[] }) {
  return (
    <div className="pf-off" role="group" aria-label="Readings that are off">
      {off.length ? <h4 className="pf-off-title">Readings that are off</h4> : null}
      {off.map((r) => <SwitchOn key={r.id} name={r.name} s={r.s} />)}
      <SignInUsageLines />
    </div>
  );
}
