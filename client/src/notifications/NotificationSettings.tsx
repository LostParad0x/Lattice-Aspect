import { useEffect, useState } from 'react';
import type { NotificationSettings as Choices, NotificationStatus } from '@shared/notifications';
import { request } from '../api';
import { useApp } from '../store';
import { desktop } from '../workspaces/desktop';
import { relTime } from '../components/ui';
import { SetGroup, SetLabel, SetNote, SetRow, Toggle } from '../workspaces/settings/rows';

/**
 * Windows notifications (2026-10-27; docs/NOTIFICATIONS.md) in Settings: what they cover, whether they also show while
 * Agentic OS is in front, and a test. They are shown by the desktop app on the PC; this page only changes the choices.
 * Since the two-pane Settings (2026-11-12) each choice is a switch with one line (`short`, kept in step with the catalog's
 * words in workspaces/settings/catalog.ts); where the line leaves something out, the whole of `hint` is its detail.
 */
export const CHOICES: Array<{ key: keyof Choices; label: string; hint: string; short?: string }> = [
  { key: 'needs', label: 'Needs you', hint: 'An agent waiting for your approval or answer, a reply to a handoff, a reply that failed, a network or Orchestrator request, or a device asking to pair.', short: 'Agents waiting for you, replies that failed, and requests.' },
  { key: 'replies', label: 'Replies and finished runs', hint: 'A reply to a message you sent, and a Team Run that finished, paused or reached a limit without you stopping it.', short: 'Replies to your messages, and Team Runs that finished without you stopping them.' },
  { key: 'reminders', label: 'Task reminders', hint: 'The reminders you set on checklist items in Tasks.' },
  { key: 'health', label: 'Health warnings', hint: 'When an MCP gateway key will expire in eight days, and when it has expired. The Health list in System has the rest.', short: 'When an MCP gateway key is about to expire, and when it has.' },
  { key: 'whenFocused', label: 'Also while Lattice Aspect is in front', hint: 'Otherwise only reminders, health warnings and tests show while you’re using the app. Needs you shows the rest.', short: 'Show them while you are using the app too.' },
];

async function readProblem() {
  try { return await desktop.bridge?.notifications?.problem?.() ?? null; }
  catch { return 'Could not check whether this copy can show Windows notifications. Reopen these settings to try again.'; }
}

export function NotificationTest({ problem, where, whereLine, enabled, onTest }: {
  problem?: string | null; where: string; whereLine: string; enabled: boolean; onTest: () => void;
}) {
  const checking = problem === undefined;
  return (
    <SetRow id="notify-test" name="Send a test notification" hint={checking ? 'Checking this copy of Lattice Aspect…' : problem ? 'Windows notifications are unavailable.' : whereLine}
      detail={!checking && !problem ? where : undefined} extra={problem ? <SetNote tone="warn">{problem}</SetNote> : undefined}>
      <button className="btn sm" disabled={!enabled || checking || !!problem} onClick={onTest} title={problem || undefined}>
        Send a test
      </button>
    </SetRow>
  );
}

export function NotificationSettings() {
  const toast = useApp((s) => s.toast);
  const [status, setStatus] = useState<NotificationStatus | { error: string }>();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>();
  useEffect(() => {
    let revision = 0;
    const check = () => {
      const current = ++revision;
      void readProblem().then(reason => { if (current === revision) setProblem(reason); });
    };
    check();
    window.addEventListener('focus', check);
    return () => { revision++; window.removeEventListener('focus', check); };
  }, []);
  useEffect(() => {
    let live = true;
    request<NotificationStatus>('GET', '/api/notifications')
      .then((s) => live && setStatus(s))
      .catch((e) => live && setStatus({ error: (e as Error).message }));
    return () => {
      live = false;
    };
  }, []);
  if (!status) return <><SetLabel>What they cover</SetLabel><SetNote>Reading the settings…</SetNote></>;
  if ('error' in status) return <><SetLabel>What they cover</SetLabel><SetNote tone="err">{status.error}</SetNote></>;

  // the box changes at once; the service's answer is kept, or the choice goes back if it was refused
  const set = async (patch: Partial<Choices>) => {
    const before = status.settings;
    const keep = (settings: Choices) => setStatus((s) => (s && !('error' in s) ? { ...s, settings } : s));
    keep({ ...before, ...patch });
    setBusy(true);
    try {
      keep(await request<Choices>('PATCH', '/api/notifications/settings', patch));
    } catch (e) {
      keep(before);
      toast((e as Error).message, 'danger');
    } finally {
      setBusy(false);
    }
  };
  const test = async () => {
    setBusy(true);
    try {
      const reason = await readProblem();
      setProblem(reason);
      if (reason) return;
      await request('POST', '/api/notifications/test');
      toast('Test notification requested. Windows notification settings may affect delivery.', 'ok');
    } catch (e) {
      toast((e as Error).message, 'danger');
    } finally {
      setBusy(false);
    }
  };
  const where = desktop.canNotify
    ? `Windows shows them. Clicking one brings Lattice Aspect forward and opens what it’s about. Nothing is answered or sent from a notification. If none appear, check that Windows allows notifications from Lattice Aspect (Windows Settings › System › Notifications) and that Do not disturb is off.${status.collectedAt ? ` Last collected ${relTime(status.collectedAt)}.` : ''}`
    : desktop.available
      ? 'This desktop app is too old for Windows notifications. They’ll show once you install the update. Your choices below are kept until then.'
      : 'The Lattice Aspect desktop app on the PC shows them, using the choices you make here.';
  // the one line under the test: where they show, or why not yet; `where` in full is its detail
  const whereLine = desktop.canNotify ? `Shows one notification from this PC.${status.collectedAt ? ` Last collected ${relTime(status.collectedAt)}.` : ''}` : desktop.available ? 'This desktop app is too old for Windows notifications.' : 'The Lattice Aspect desktop app on the PC shows them.';
  return (
    <>
      <SetLabel>What they cover</SetLabel>
      <SetGroup label="What Windows notifications cover">
        {CHOICES.map((c) => (
          <SetRow key={c.key} id={`notify-${c.key}`} name={c.label} hint={c.short ?? c.hint} detail={c.short ? c.hint : undefined}>
            <Toggle label={c.label} checked={status.settings[c.key]} disabled={busy} onChange={(on) => void set({ [c.key]: on })} />
          </SetRow>
        ))}
      </SetGroup>
      <SetLabel>On this PC</SetLabel>
      <SetGroup>
        <NotificationTest problem={problem} where={where} whereLine={whereLine} enabled={!busy && desktop.canNotify} onTest={() => void test()} />
      </SetGroup>
    </>
  );
}
