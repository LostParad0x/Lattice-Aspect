import { useState } from 'react';
import { TriangleAlert } from 'lucide-react';
import { readingVia, type StoredSignInProvider, type StoredSignInReport, type StoredSignInStatus } from '@shared/usage-signin';
import { approvalToken } from '../api';
import { useApp } from '../store';
import { platformApi } from './api';
import { connectedUsageQuery, crewUsageQuery, signInUsageQuery, useSignInUsage, usageHistoryQuery } from './hooks';
import { agoText } from './usage-view';
import { SetGroup, SetLabel, SetNote, SetRow, Toggle } from '../workspaces/settings/rows';

/**
 * Live usage through the sign-in each tool already holds (upgrade plan, 2026-11-10; server/platform/signin/).
 *
 * In Settings: one switch per provider, all off until the owner turns one on, each with the paragraph that says exactly
 * what turning it on does. A change is a real action, sent with this start's approval token; the service writes the one
 * key in data/config.json and asks nothing at once (its own schedule asks at its next tick).
 */
export function SignInUsageSettings() {
  const toast = useApp((s) => s.toast);
  const { data, error } = useSignInUsage();
  const [busy, setBusy] = useState<StoredSignInProvider>();
  const set = async (provider: StoredSignInProvider, on: boolean) => {
    setBusy(provider);
    try {
      await platformApi.setSignIn(provider, on, await approvalToken());
      signInUsageQuery.refresh();
      crewUsageQuery.refresh();
      connectedUsageQuery.refresh();
      usageHistoryQuery.refresh();
    } catch (e) {
      toast((e as Error).message, 'danger');
    } finally {
      setBusy(undefined);
    }
  };
  return <SignInUsageView report={data} error={error} busy={!!busy} now={Date.now()} onSet={(provider, on) => void set(provider, on)} />;
}

/**
 * The readings as drawn (Settings › Usage, 2026-11-12): a row per tool with its switch, how its last ask went and whose
 * usage it is on one line, and the server's paragraph on what turning it on does (`explain`) in full behind "What this
 * does", never shortened. It holds no state and calls nothing by itself (exported for the tests).
 */
export function SignInUsageView({ report, error, busy, now, onSet }: { report?: StoredSignInReport; error?: string; busy?: boolean; now: number; onSet: (provider: StoredSignInProvider, on: boolean) => void }) {
  return (
    <>
      <SetLabel setting="usage-readings">Readings</SetLabel>
      {!report && !error ? <SetNote>Reading the settings…</SetNote> : null}
      {!report && error ? <SetNote tone="err">{error}</SetNote> : null}
      {report ? (
        <SetGroup label="Live usage from each tool">
          {report.removedCursorSetting ? <SetNote>Cursor (removed)</SetNote> : null}
          {report.providers.map((p) => (
            <SetRow key={p.provider} name={p.tool} hint={<ReadingLine p={p} now={now} />} detail={p.explain}>
              <Toggle label={`Live usage from ${p.tool}`} checked={p.on} disabled={busy} onChange={(on) => onSet(p.provider, on)} />
            </SetRow>
          ))}
        </SetGroup>
      ) : null}
    </>
  );
}

/** "● Last read 2m ago · Anthropic": a green dot for a reading, amber for a failed ask, grey otherwise; "Off" while off. */
function ReadingLine({ p, now }: { p: StoredSignInStatus; now: number }) {
  if (!p.on) return <>Off · {p.company}</>;
  const dot = p.state === 'ok' ? 'ok' : p.state === 'failed' ? 'warn' : 'idle';
  return (
    <>
      <span className={`set-dot ${dot}`} aria-hidden="true" />
      {statusText(p, now).replace(/\.$/, '')} · {p.company}
    </>
  );
}

/** The words beside a switch that is on: how its last ask went (exported for the tests). */
export function statusText(p: StoredSignInStatus, now: number): string {
  // asked through the tool's own CLI first (Claude, 2026-11-19): which of the two gave the newest reading
  const how = p.via === 'cli' && p.lastReadVia ? (p.lastReadVia === 'cli' ? ' from its CLI' : ' through its sign-in (its CLI gave none)') : '';
  if (p.state === 'ok') return `Last read ${agoText(p.lastReadingAt, now) ?? 'just now'}${how}.`;
  if (p.state === 'waiting') return 'Not asked yet; the first reading comes within a minute.';
  if (p.state === 'paused') return p.reason ?? 'Paused.';
  // nothing to read for now and no fault (not signed in to the tool, a company sign-in, no subscription)
  if (p.state === 'skipped') return p.reason ?? 'Not read.';
  return `Last ask failed ${agoText(p.lastAttemptAt, now) ?? ''}: ${p.reason ?? 'no reason given'}`;
}

/**
 * In the usage block: for a provider that is off, one line saying it can be turned on in Settings; for the ones that are
 * on and wait for their first ask, one line saying it comes within a minute (until then the rows still show what was read
 * before, 2026-11-10); while Agentic OS is paused, one line saying nothing is asked; for one that is on and failing, its
 * reason and how long ago; for one with nothing to read for now and no fault (skipped: not signed in to the tool, a
 * company sign-in, no subscription), its reason as a plain note with no warning sign. In
 * the navigation's block (navigation) the readings that are off are left out, as System, Usage and limits says them, and
 * so is the pause, which the app shows itself, and so is a skip's note, which the runtime's own line there says in a few
 * words (RailUsage.tsx). Nothing here raises a notification.
 */
export function SignInUsageLines({ navigation = false }: { navigation?: boolean }) {
  const { data } = useSignInUsage();
  return <SignInUsageLinesView report={data} now={Date.now()} navigation={navigation} />;
}

/** "Claude Code", "Claude Code and Codex", "Claude Code, Codex and Grok CLI". */
const toolList = (tools: string[]): string => (tools.length < 2 ? tools.join('') : `${tools.slice(0, -1).join(', ')} and ${tools[tools.length - 1]}`);

export function SignInUsageLinesView({ report, now, navigation = false }: { report?: StoredSignInReport; now: number; navigation?: boolean }) {
  if (!report) return null;
  const on = report.providers.filter((p) => p.on);
  const waiting = on.filter((p) => p.state === 'waiting').map((p) => p.tool);
  const paused = on.filter((p) => p.state === 'paused');
  return (
    <>
      {navigation ? null : report.providers.filter((p) => !p.on).map((p) => (
        <p key={p.provider} className="fr-usage-switch" role="note">
          {p.tool}: live usage through {readingVia(p)} is off. It can be turned on in Settings.
        </p>
      ))}
      {waiting.length ? (
        <p key="waiting" className="fr-usage-switch" role="status">
          {toolList(waiting)}: live usage is on and the first reading comes within a minute.
        </p>
      ) : null}
      {!navigation && paused.length ? (
        <p key="paused" className="fr-usage-switch" role="status">
          {toolList(paused.map((p) => p.tool))}: {paused[0]!.reason ?? 'Lattice Aspect is paused, so nothing is asked until the pause is released.'}
        </p>
      ) : null}
      {/* nothing to read for now and no fault (not signed in, a company sign-in, no subscription): a plain note.
          Not in the navigation, where the runtime's own line already says it in a few words with this in its tooltip. */}
      {navigation ? null : on.filter((p) => p.state === 'skipped').map((p) => (
        <p key={`skip-${p.provider}`} className="fr-usage-switch" role="note">
          {p.tool}: {p.reason ?? 'not read.'}
        </p>
      ))}
      {on.filter((p) => p.state === 'failed').map((p) => (
        <p key={p.provider} className="fr-usage-warn" role="status" title={p.reason}>
          <TriangleAlert size={11} aria-hidden /> {p.tool}: {p.reason ?? 'the last ask gave no reading.'} ({agoText(p.lastAttemptAt, now) ?? 'just now'})
        </p>
      ))}
    </>
  );
}
